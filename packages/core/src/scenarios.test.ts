import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASK_BOT_REMIND_MS, createAskBotRuntime } from "./asks/runtime.js";
import { ASK_FOLLOWUP_PREFIX, isProactiveOrigin, jobEndLines } from "./follow-up.js";
import { JobRuntime } from "./jobs/runtime.js";
import { createRoomRuntime, type RoomMemberSession } from "./rooms/runtime.js";
import { createSessionPool } from "./session-pool.js";
import { attachBotSession, type PiSessionLike } from "./session-runtime.js";
import { openDb } from "./store/db.js";
import { JobsRepo } from "./store/jobs-repo.js";
import { migrate } from "./store/migrations.js";
import { RoomsRepo } from "./store/rooms-repo.js";
import { closeQuietly } from "./store/test-helpers.js";
import type { DatabaseSync } from "node:sqlite";
import { enterRoomTurn } from "./rooms/turn-context.js";
import { createSubagentTool, type SubagentChild } from "./tools/subagent.js";
import { JOB_FOLLOWUP_PREFIX } from "./wakeup-format.js";
import type { BotSession } from "./bot-session.js";

const dirs: string[] = [];
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0).reverse()) closeQuietly(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakePi implements PiSessionLike {
  streaming = false;
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  get isStreaming(): boolean {
    return this.streaming;
  }
  emit(event: AgentSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  async prompt(): Promise<void> {}
  async steer(): Promise<unknown> {
    return undefined;
  }
  async followUp(): Promise<unknown> {
    return undefined;
  }
  async abort(): Promise<void> {}
  async compact(): Promise<unknown> {
    return undefined;
  }
  getContextUsage() {
    return undefined;
  }
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

function assistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function scriptedMember(botId: string, reply: string): RoomMemberSession {
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    botId,
    async prompt() {
      const message = {
        id: `${botId}-1`,
        botId,
        role: "assistant" as const,
        text: reply,
        createdAt: 1,
      };
      for (const listener of listeners) {
        listener({ type: "message.start", message });
        listener({ type: "message.end", botId, messageId: message.id, message });
      }
    },
    async abort() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async dispose() {},
  };
}

class FakeSession implements BotSession {
  readonly botId: string;
  running = false;
  private readonly listeners = new Set<(event: ServerEvent) => void>();
  constructor(botId: string) {
    this.botId = botId;
  }
  get isRunning(): boolean {
    return this.running;
  }
  compacting = false;
  async compact(): Promise<void> {}
  getPlan(): never[] {
    return [];
  }
  getActivity(): null {
    return null;
  }
  getContextUsage(): undefined {
    return undefined;
  }
  emit(event: ServerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  async prompt(): Promise<void> {}
  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async setModel(): Promise<void> {}
  async abort(): Promise<void> {}
  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async dispose(): Promise<void> {
    this.listeners.clear();
  }
}

describe("M3.2 scenarios", () => {
  it("shows a job's end line before the model answers, once, in 1:1 and in a room", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    const followUp = `${JOB_FOLLOWUP_PREFIX}编码任务 结束（成功，用时 3 分钟）\nlast log line`;
    await session.followUp(followUp);
    // pi echoes the prompt first; the line is in the chat before the model says anything.
    pi.emit({ type: "message_start", message: { role: "user", content: followUp, timestamp: 1 } });
    const systemLines = () => events.filter((event) => event.type === "message.end" && event.message.role === "system");
    expect(systemLines()).toHaveLength(1);
    const silent = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message: silent });
    pi.emit({ type: "message_end", message: silent });
    const [ended] = systemLines();
    expect(systemLines()).toHaveLength(1);
    expect(ended?.type === "message.end" && ended.message.text).toBe(
      "后台任务「编码任务」已完成（成功，用时 3 分钟）：last log line",
    );
    expect(ended?.type === "message.end" && ended.message.origin).toBe("job");
    await session.dispose();

    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-scen-room-"));
    dirs.push(dataDir);
    const repo = new RoomsRepo(db);
    const roomEvents: ServerEvent[] = [];
    const runtime = createRoomRuntime({
      repo,
      bots: {
        get(id) {
          if (id === "alice") return { id: "alice", name: "Alice" };
          if (id === "bob") return { id: "bob", name: "Bob" };
          return undefined;
        },
      },
      dataDir,
      broadcast: (event) => roomEvents.push(event),
      createMemberSession: async (_roomId, botId) => scriptedMember(botId, "NO_REPLY"),
    });
    runtime.create({ id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice" });
    await runtime.followUp("team", "alice", followUp, { reopen: true });
    const texts = runtime
      .history("team")
      .messages.filter((message) => message.role === "system")
      .map((message) => message.text);
    expect(texts).toEqual(["后台任务「编码任务」已完成（成功，用时 3 分钟）：last log line"]);
    expect(
      roomEvents.some(
        (event) =>
          event.type === "message.end" &&
          event.message.origin === "job" &&
          event.message.text.includes("后台任务「编码任务」已完成"),
      ),
    ).toBe(true);
  });

  it("records a background subagent's room so the result can appear there", async () => {
    const child: SubagentChild = {
      async prompt() {
        return "结论";
      },
      async abort() {},
      async dispose() {},
    };
    const options: unknown[] = [];
    const tool = createSubagentTool({
      botId: "alice",
      createChild: async () => child,
      startTask: async (_botId, _kind, _title, _run, taskOptions) => {
        options.push(taskOptions);
        return { id: "job-room" };
      },
    });
    const leave = enterRoomTurn("alice", "team");
    try {
      await tool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    } finally {
      leave();
    }
    expect(options).toEqual([{ roomId: "team" }]);

    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-scen-job-"));
    dirs.push(dataDir);
    const jobs = new JobRuntime({ repo: new JobsRepo(db), dataDir, workspaceDir: dataDir });
    const job = await jobs.startTask("alice", "agent", "调研", async () => ({ status: "succeeded", text: "结论" }), {
      roomId: "team",
    });
    expect(job.roomId).toBe("team");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = jobs.get(job.id);
      if (current !== undefined && current.status !== "running") {
        expect(current.roomId).toBe("team");
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("job did not finish");
  });

  it("gives the asking bot a follow-up turn when the target fails or times out", async () => {
    vi.useFakeTimers();
    try {
      const dataDir = mkdtempSync(join(tmpdir(), "pibot-scen-ask-"));
      dirs.push(dataDir);
      const deliveries: Array<{ botId: string; text: string }> = [];
      const runtime = createAskBotRuntime({
        dataDir,
        listBots: () => [
          { id: "alice", name: "Alice" },
          { id: "bob", name: "Bob" },
        ],
        deliver: async (input) => {
          if (input.botId === "bob") throw new Error("down");
          deliveries.push(input);
        },
        notice: () => undefined,
        now: () => 1000,
      });
      await runtime.ask("alice", "bob", "在吗");
      await Promise.resolve();
      expect(deliveries.some((row) => row.botId === "alice" && row.text.startsWith(ASK_FOLLOWUP_PREFIX) && row.text.includes("没能收到"))).toBe(
        true,
      );

      const slowDir = mkdtempSync(join(tmpdir(), "pibot-scen-ask2-"));
      dirs.push(slowDir);
      const slowDeliveries: Array<{ botId: string; text: string }> = [];
      const slow = createAskBotRuntime({
        dataDir: slowDir,
        listBots: () => [
          { id: "alice", name: "Alice" },
          { id: "bob", name: "Bob" },
        ],
        deliver: async (input) => {
          slowDeliveries.push(input);
        },
        notice: () => undefined,
        now: () => 1000,
      });
      await slow.ask("alice", "Bob", "部署好了吗");
      vi.advanceTimersByTime(ASK_BOT_REMIND_MS);
      await Promise.resolve();
      expect(
        slowDeliveries.some(
          (row) => row.botId === "alice" && row.text.includes("10 分钟没回复你的问题「部署好了吗」"),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps job-finish replies with the origin the push path already honours", () => {
    const [text] = jobEndLines(`${JOB_FOLLOWUP_PREFIX}编码任务 结束（成功，用时 3 分钟）\nlast`);
    expect(text).toContain("后台任务「编码任务」已完成");
    expect(isProactiveOrigin("job")).toBe(true);
    expect(isProactiveOrigin("wakeup")).toBe(true);
    expect(isProactiveOrigin("bot")).toBe(false);
  });

  it("emits room received before any agent event and leaves the 1:1 session untouched", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-scen-recv-"));
    dirs.push(dataDir);
    const repo = new RoomsRepo(db);
    const events: ServerEvent[] = [];
    const runtime = createRoomRuntime({
      repo,
      bots: {
        get(id) {
          if (id === "alice") return { id: "alice", name: "Alice" };
          if (id === "bob") return { id: "bob", name: "Bob" };
          return undefined;
        },
      },
      dataDir,
      broadcast: (event) => events.push(event),
      createMemberSession: async (_roomId, botId) => scriptedMember(botId, "ok"),
    });
    runtime.create({ id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice" });
    await runtime.send({ roomId: "team", text: "@Alice 大家好" });
    const receivedAt = events.findIndex(
      (event) => event.type === "bot.activity" && event.activity?.kind === "received" && event.activity.roomId === "team",
    );
    const agentAt = events.findIndex(
      (event) => event.type === "message.start" && event.message.role === "assistant",
    );
    expect(receivedAt).toBeGreaterThanOrEqual(0);
    expect(receivedAt).toBeLessThan(agentAt);

    const poolEvents: ServerEvent[] = [];
    const pool = createSessionPool({
      createSession: async (botId) => new FakeSession(botId),
    });
    pool.subscribe((_botId, event) => poolEvents.push(event));
    const bot = await pool.getOrCreate("alice");
    (bot.session as FakeSession).emit({
      type: "bot.activity",
      botId: "alice",
      activity: { kind: "received", label: "已收到", roomId: "team", since: 1 },
    });
    expect(poolEvents).toEqual([]);
    expect(bot.session.getActivity()).toBeNull();
    await pool.disposeAll();
  });
});
