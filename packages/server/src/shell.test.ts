import * as core from "@pibot/core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestFrame, ServerEvent, ServerFrame } from "@pibot/protocol";
import { WebSocket, type RawData } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BOT } from "./config.js";
import type {
  ApprovalControllerLike,
  BotSessionLike,
  HistoryPage,
  JobRuntimeLike,
  SessionPoolLike,
} from "./contracts.js";
import { createPibotServer, type PibotServer } from "./server.js";

const HISTORY: HistoryPage = { messages: [], tools: [], hasMore: false };

interface TestClient {
  request(req: RequestFrame["req"]): Promise<ServerFrame>;
  next(predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  close(): void;
}

function connect(url: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const frames: ServerFrame[] = [];
    const waiters: Array<{
      predicate: (frame: ServerFrame) => boolean;
      resolve: (frame: ServerFrame) => void;
    }> = [];
    let counter = 0;
    socket.on("message", (data: RawData) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      const index = waiters.findIndex((waiter) => waiter.predicate(frame));
      if (index >= 0) {
        const waiter = waiters.splice(index, 1)[0];
        waiter?.resolve(frame);
      } else {
        frames.push(frame);
      }
    });
    const next = (predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame> => {
      const index = frames.findIndex(predicate);
      if (index >= 0) {
        const frame = frames.splice(index, 1)[0];
        if (frame !== undefined) return Promise.resolve(frame);
      }
      return new Promise((resolveNext, rejectNext) => {
        const timer = setTimeout(() => rejectNext(new Error("timed out waiting for frame")), 5_000);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolveNext(frame);
          },
        });
      });
    };
    const request = async (req: RequestFrame["req"]): Promise<ServerFrame> => {
      counter += 1;
      const id = `shell-${counter}`;
      socket.send(JSON.stringify({ id, req } satisfies RequestFrame));
      return next((frame) => frame.kind === "res" && frame.id === id);
    };
    socket.once("open", () => resolve({ request, next, close: () => socket.close() }));
    socket.once("error", reject);
  });
}

function isEvent(type: ServerEvent["type"]): (frame: ServerFrame) => boolean {
  return (frame): frame is Extract<ServerFrame, { kind: "ev" }> =>
    frame.kind === "ev" && frame.event.type === type;
}

interface TestRuntime {
  server: PibotServer;
  pool: SessionPoolLike;
  jobs: JobRuntimeLike;
  db: ReturnType<typeof core.openDb>;
  dataDir: string;
}

let current: TestRuntime | undefined;

async function start(): Promise<TestRuntime> {
  core.registerFakeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-server-shell-"));
  const workspaceDir = join(dataDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const db = core.openDb(":memory:");
  core.migrate(db);
  let emit: (event: ServerEvent) => void = () => undefined;
  let pool: SessionPoolLike;
  const gate = core.createApprovalGate({
    repo: new core.ApprovalsRepo(db),
    security: () => ({ approvalMode: "dangerous" as const, dangerousCommands: ["rm -rf"], approvalTimeoutSec: 30, unattendedDailyRuns: 10 }),
    onEvent: (event) => emit(event),
  });
  const jobs = new core.JobRuntime({
    repo: new core.JobsRepo(db),
    dataDir,
    workspaceDir,
    approvalGate: gate,
    onUpdate: (job) => emit({ type: "job.update", job }),
    onFinished: async (job) => {
      const bot = await pool.getOrCreate(job.botId);
      await bot.session.followUp(`[JOB:done] ${job.title} 结束（${job.status}）`);
    },
  });
  pool = core.createSessionPool({
    activeJobs: (botId) => jobs.activeJobs(botId),
    createSession: async (botId) =>
      core.createPiBotSession({
        botId,
        dataDir,
        cwd: workspaceDir,
        model: "fake/echo",
        tools: [
          ...core.createShellToolDefinitions({
            botId,
            cwd: workspaceDir,
            approvalGate: gate,
            startBackground: core.backgroundStarter(jobs, botId),
          }),
          ...core.createJobTools(jobs, botId),
        ],
      }),
  });
  const server = await createPibotServer({
    pool,
    bots: [DEFAULT_BOT],
    dataDir,
    workspaceDir,
    decideInbound: (input, state) =>
      state.running && input.kind === "user"
        ? { action: "steer", reason: "steer" }
        : { action: "prompt", reason: "idle" },
    readHistory: () => HISTORY,
    approvalGate: gate,
    jobRuntime: jobs,
  });
  emit = server.broadcast;
  current = { server, pool, jobs, db, dataDir };
  return current;
}

afterEach(async () => {
  if (current === undefined) return;
  await current.pool.disposeAll();
  await current.server.close();
  current.db.close();
  rmSync(current.dataDir, { recursive: true, force: true });
  current = undefined;
});

describe("server shell capability", () => {
  it("denies a dangerous fake-model command without creating a job", async () => {
    const runtime = await start();
    const base = await runtime.server.listen({ port: 0 });
    const client = await connect(base.replace(/^http/, "ws") + "/ws");
    expect(await client.request({ type: "chat.send", botId: "main", text: "删除" })).toMatchObject({
      kind: "res",
      ok: true,
    });
    const request = await client.next(isEvent("approval.request"));
    if (request.kind !== "ev" || request.event.type !== "approval.request") throw new Error("missing approval");
    expect(request.event.command).toBe("rm -rf ./tmp-demo");
    expect(await client.request({ type: "approval.respond", approvalId: request.event.approvalId, decision: "deny" })).toMatchObject({
      kind: "res",
      ok: true,
    });
    await client.next((frame) => frame.kind === "ev" && frame.event.type === "tool.update" && frame.event.tool.status === "error");
    expect(runtime.jobs.list("main")).toEqual([]);
    client.close();
  });

  it("skips a pending card when the owner sends a new message", async () => {
    const runtime = await start();
    const base = await runtime.server.listen({ port: 0 });
    const client = await connect(base.replace(/^http/, "ws") + "/ws");
    expect(await client.request({ type: "chat.send", botId: "main", text: "删除" })).toMatchObject({ kind: "res", ok: true });
    const request = await client.next(isEvent("approval.request"));
    if (request.kind !== "ev" || request.event.type !== "approval.request") throw new Error("missing approval");
    expect(await client.request({ type: "chat.send", botId: "main", text: "先别删" })).toMatchObject({ kind: "res", ok: true });
    const resolved = await client.next(isEvent("approval.resolved"));
    expect(resolved.kind === "ev" && resolved.event.type === "approval.resolved" ? resolved.event.decision : "").toBe("skipped");
    await client.next((frame) => frame.kind === "ev" && frame.event.type === "tool.update" && frame.event.tool.status === "error");
    await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "turn.state" && frame.event.botId === "main" && frame.event.state === "idle",
    );
    expect(await client.request({ type: "approval.respond", approvalId: request.event.approvalId, decision: "allow" })).toMatchObject({
      kind: "res",
      ok: false,
    });
    expect(runtime.jobs.list("main")).toEqual([]);
    client.close();
  });

  it("skips a pending card when the owner stops the turn", async () => {
    const runtime = await start();
    const base = await runtime.server.listen({ port: 0 });
    const client = await connect(base.replace(/^http/, "ws") + "/ws");
    expect(await client.request({ type: "chat.send", botId: "main", text: "删除" })).toMatchObject({ kind: "res", ok: true });
    await client.next(isEvent("approval.request"));
    expect(await client.request({ type: "chat.abort", botId: "main" })).toMatchObject({ kind: "res", ok: true });
    const resolved = await client.next(isEvent("approval.resolved"));
    expect(resolved.kind === "ev" && resolved.event.type === "approval.resolved" ? resolved.event.decision : "").toBe("skipped");
    await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "turn.state" && frame.event.botId === "main" && frame.event.state === "idle",
    );
    client.close();
  });

  it("publishes a completed background job and one job-origin follow-up", async () => {
    const runtime = await start();
    const base = await runtime.server.listen({ port: 0 });
    const client = await connect(base.replace(/^http/, "ws") + "/ws");
    expect(await client.request({ type: "chat.send", botId: "main", text: "后台" })).toMatchObject({ kind: "res", ok: true });
    const running = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "job.update" && frame.event.job.status === "running",
    );
    expect(running.kind === "ev" && running.event.type === "job.update").toBe(true);
    const succeeded = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "job.update" && frame.event.job.status === "succeeded",
    );
    expect(succeeded.kind === "ev" && succeeded.event.type === "job.update").toBe(true);
    const followUp = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "message.end" && frame.event.message.origin === "job",
    );
    expect(followUp.kind === "ev" && followUp.event.type === "message.end").toBe(true);
    client.close();
  });
});
