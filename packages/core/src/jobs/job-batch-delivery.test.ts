import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { attachBotSession, type PiSessionLike } from "../session-runtime.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { migrate } from "../store/migrations.js";
import { openDb } from "../store/db.js";
import { closeQuietly } from "../store/test-helpers.js";
import { JOB_DONE_PREFIX } from "../wakeup-format.js";
import { JobRuntime } from "./runtime.js";

const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) closeQuietly(db);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** pi with a turn the test ends by hand; a prompt throws while `down` is set. */
class ScriptedPi implements PiSessionLike {
  streaming = false;
  down = false;
  prompts: string[] = [];
  followUps: string[] = [];
  private readonly releases: Array<() => void> = [];

  get isStreaming(): boolean {
    return this.streaming;
  }

  async prompt(text: string): Promise<void> {
    if (this.down) throw new Error("provider down");
    this.prompts.push(text);
    this.streaming = true;
    await new Promise<void>((resolve) => this.releases.push(resolve));
    this.streaming = false;
  }

  finish(): void {
    this.releases.shift()?.();
  }

  async steer(): Promise<void> {}

  async followUp(text: string): Promise<void> {
    this.followUps.push(text);
  }

  async abort(): Promise<void> {}

  async compact(): Promise<void> {}

  getContextUsage(): undefined {
    return undefined;
  }

  subscribe(_listener: (event: AgentSessionEvent) => void): () => void {
    return () => undefined;
  }

  dispose(): void {}
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("job results batched during a private run", () => {
  it("keeps a result owed when its session is disposed while it waits behind a room", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-job-closed-"));
    directories.push(dataDir);
    const repo = new JobsRepo(db);
    const pi = new ScriptedPi();
    let session = attachBotSession({ botId: "main", session: pi });
    let deliverySettled = false;
    const runtime = new JobRuntime({
      repo, dataDir, workspaceDir: dataDir,
      onFinished: async (job) => {
        try {
          await session.followUp(`${JOB_DONE_PREFIX}${job.title} 结束`);
          return true;
        } catch {
          return false;
        } finally {
          deliverySettled = true;
        }
      },
    });
    const room = session.prompt("群里的工作", { roomId: "team" });
    await until(() => pi.prompts.length === 1, "the room's turn");
    const job = await runtime.startTask("main", "agent", "结果不能丢", async () => ({ status: "succeeded", text: "结果" }));
    await until(() => runtime.get(job.id)?.status === "succeeded", "finished job");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    await session.dispose();
    pi.finish();
    await room;
    await until(() => deliverySettled, "closed-session delivery");
    expect(repo.get(job.id)?.deliveredAt).toBeNull();

    const nextPi = new ScriptedPi();
    session = attachBotSession({ botId: "main", session: nextPi });
    const redelivered = runtime.redeliverPending();
    await until(() => nextPi.prompts.length === 1, "result redelivery");
    nextPi.finish();
    expect(await redelivered).toBe(1);
    expect(repo.get(job.id)?.deliveredAt).not.toBeNull();
    await session.dispose();
  });

  it("leaves both jobs owed when the merged turn fails, and redelivers each one", async () => {
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-job-batch-"));
    directories.push(dataDir);
    const repo = new JobsRepo(db);
    const pi = new ScriptedPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    // As the server's deliverWhereStarted: delivered once followUp resolves, owed when it throws.
    const runtime = new JobRuntime({
      repo,
      dataDir,
      workspaceDir: dataDir,
      onFinished: async (job: JobView) => {
        try {
          await session.followUp(`${JOB_DONE_PREFIX}${job.title} 结束`);
          return true;
        } catch {
          return false;
        }
      },
    });

    const owner = session.prompt("把两个调研派出去");
    await until(() => pi.prompts.length === 1, "the owner's turn");
    const one = await runtime.startTask("main", "agent", "调研一", async () => ({ status: "succeeded", text: "一" }));
    const two = await runtime.startTask("main", "agent", "调研二", async () => ({ status: "succeeded", text: "二" }));
    await until(() => runtime.get(one.id)?.status === "succeeded" && runtime.get(two.id)?.status === "succeeded", "both jobs");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    // Held for the merged turn: neither counts as delivered yet.
    expect(repo.get(one.id)?.deliveredAt).toBeNull();
    expect(repo.get(two.id)?.deliveredAt).toBeNull();

    pi.down = true;
    pi.finish();
    await owner;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(repo.get(one.id)?.deliveredAt).toBeNull();
    expect(repo.get(two.id)?.deliveredAt).toBeNull();

    // The next start hands each owed job over again.
    pi.down = false;
    const redelivered = runtime.redeliverPending();
    await until(() => pi.prompts.length === 2, "the first redelivery");
    pi.finish();
    await until(() => pi.prompts.length === 3, "the second redelivery");
    pi.finish();
    expect(await redelivered).toBe(2);
    expect(pi.prompts.slice(1).map((text) => /调研[一二]/.exec(text)?.[0])).toEqual(["调研一", "调研二"]);
    expect(repo.get(one.id)?.deliveredAt).not.toBeNull();
    expect(repo.get(two.id)?.deliveredAt).not.toBeNull();
    await session.dispose();
  });
});
