import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as core from "@pibot/core";
import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { AppStoreLike } from "../contracts.js";
import { createRoutines } from "./routines.js";
import type { BotEnvironment } from "./session-factory.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A helper child whose prompt resolves only when the test says so, or when it is aborted. */
class FakeChild {
  prompts = 0;
  private finish: ((text: string) => void) | undefined;
  prompt(): Promise<string> {
    this.prompts += 1;
    return new Promise((resolve) => {
      this.finish = resolve;
    });
  }
  done(text: string): void {
    this.finish?.(text);
  }
  aborted = false;
  async abort(): Promise<void> {
    this.aborted = true;
    // A child cut off mid-way still hands back what it had.
    this.finish?.("做了一半");
  }
  async dispose(): Promise<void> {}
}

function harness(overrides: Partial<typeof core> = {}, quietHours: { start: string; end: string } | null = null) {
  const db: DatabaseSync = core.openDb(":memory:");
  core.migrate(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-routines-"));
  cleanups.push(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const finished: JobView[] = [];
  const jobRuntime = new core.JobRuntime({
    repo: new core.JobsRepo(db),
    dataDir,
    workspaceDir: dataDir,
    onFinished: (job) => void finished.push(job),
  });
  const children: FakeChild[] = [];
  const routines = createRoutines({
    core: { ...core, ...overrides },
    db,
    store: { bots: { get: () => ({ quietHours }) } } as unknown as AppStoreLike,
    getRooms: () => undefined,
    unattended: { allowed: () => true, take: () => true },
    emit: () => undefined,
    showUnattendedFailure: () => undefined,
    jobRuntime,
    botEnvironment: () => ({}) as BotEnvironment,
    helperToolsFor: () => [],
    openHelperChild: async () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
  });
  cleanups.push(() => routines.scheduler.stop());
  /** Make the timer due now and let the scheduler look. */
  const fire = async (timerId: string): Promise<void> => {
    db.prepare("UPDATE timers SET due_at = ? WHERE id = ?").run(Date.now() - 1000, timerId);
    await routines.scheduler.tick();
  };
  return { db, routines, jobRuntime, finished, children, fire };
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 3000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("routines", () => {
  it("defers a due routine inside quiet hours and runs it once the window ends", async () => {
    let quiet = true;
    const { routines, children, jobRuntime, fire } = harness(
      { isInQuietHours: () => quiet },
      { start: "22:00", end: "08:00" },
    );
    const added = await routines.scheduler.add({ botId: "main", when: "10m", note: "检查服务器" });
    if (!added.ok) throw new Error(added.error);
    await fire(added.timer.id);
    expect(children).toHaveLength(0);
    expect((await routines.scheduler.get(added.timer.id))?.status).toBe("pending");

    quiet = false;
    await fire(added.timer.id);
    await until(() => children[0]?.prompts === 1, "quiet hours ended");
    children[0]?.done("NO_REPLY");
    await until(() => jobRuntime.list("main")[0]?.status === "succeeded", "routine ended");
  });

  it("does not start a routine again while its previous run is still going", async () => {
    const { routines, children, finished, jobRuntime, fire } = harness();
    const added = await routines.scheduler.add({ botId: "main", when: "10m", repeat: "1m", maxRuns: 2, note: "看看价格" });
    if (!added.ok) throw new Error(added.error);
    await fire(added.timer.id);
    await until(() => children.length === 1 && children[0]?.prompts === 1, "first run");
    await fire(added.timer.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(children).toHaveLength(1);
    expect(await routines.scheduler.get(added.timer.id)).toMatchObject({ runs: 1, attempts: 0, status: "pending" });

    children[0]?.done("NO_REPLY");
    await until(() => jobRuntime.list("main")[0]?.status === "succeeded", "first run ended");
    // Nothing to say: the run is recorded without waking the bot.
    expect(finished).toHaveLength(0);
    await fire(added.timer.id);
    await until(() => children.length === 2, "next run after the first ended");
    expect(await routines.scheduler.get(added.timer.id)).toMatchObject({ runs: 2, status: "fired" });
    children[1]?.done("NO_REPLY");
    await until(() => jobRuntime.list("main").every((job) => job.status !== "running"), "second run ended");
  });

  it("calls a run cut off by the timeout a failure, not a result", async () => {
    const { routines, jobRuntime, finished, children, fire } = harness({ SUBAGENT_BACKGROUND_TIMEOUT_MS: 50 });
    const added = await routines.scheduler.add({ botId: "main", when: "10m", note: "整理日报" });
    if (!added.ok) throw new Error(added.error);
    await fire(added.timer.id);
    await until(() => finished.length === 1, "timed out");
    expect(finished[0]).toMatchObject({ status: "failed" });
    const note = await jobRuntime.followUpText(finished[0] as JobView);
    expect(note).toContain("结束（失败）");
    expect(note).toContain("分钟没做完，已停止");
    expect(note).toContain(`定时任务 ${added.timer.id}`);
    // Let the cut-off child wind down before the database closes.
    await until(() => children[0]?.aborted === true, "child aborted");
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});
