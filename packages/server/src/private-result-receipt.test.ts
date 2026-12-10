import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPiBotSession, createSessionPool, JobRuntime, JobsRepo, migrate,
  openDb, registerFakeProvider,
} from "@pibot/core";
import { describe, expect, it } from "vitest";
import { deliverJobText } from "./runtime/jobs.js";

function transcriptRoles(dataDir: string): string[] {
  return readFileSync(join(dataDir, "sessions/main.jsonl"), "utf8").trim().split("\n").flatMap((line) => {
    const entry: unknown = JSON.parse(line);
    if (typeof entry !== "object" || entry === null || !("message" in entry)) return [];
    const message = entry.message;
    return typeof message === "object" && message !== null && "role" in message && typeof message.role === "string" ? [message.role] : [];
  });
}

describe("private job result restart boundaries with real pi and SQLite", () => {
  it.each(["before prompt", "after transcript", "after receipt"] as const)("delivers once across restart %s", async (boundary) => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-private-receipt-"));
    const database = join(dataDir, "pibot.db");
    let db = openDb(database);
    migrate(db);
    registerFakeProvider();
    const pool = createSessionPool({ createSession: (botId) => createPiBotSession({ botId, dataDir, model: "fake/echo" }) });
    let repo = new JobsRepo(db);
    repo.create({ id: "result-1", botId: "main", kind: "agent", title: "结果", status: "succeeded", spec: {}, endedAt: Date.now() });
    const delivered: string[] = [];
    const runtime = (fault?: typeof boundary) => new JobRuntime({
      repo, dataDir, workspaceDir: dataDir,
      onFinished: async (job) => {
        if (fault === "before prompt") return false;
        delivered.push(job.id);
        const accepted = await deliverJobText({
          getRooms: () => undefined, getPool: () => pool,
          showUnattendedFailure: () => { throw new Error("unexpected delivery failure"); },
        }, job, "[JOB:done] 结果结束：已完成");
        // Simulate the process stopping after pi's JSONL writes and before jobs.delivered_at.
        return fault === "after transcript" ? false : accepted;
      },
    });
    try {
      await runtime(boundary).redeliverPending();
      expect(repo.get("result-1")?.deliveredAt !== null).toBe(boundary === "after receipt");
      for (let restart = 0; restart < 2; restart += 1) {
        await pool.disposeAll();
        db.close();
        db = openDb(database);
        repo = new JobsRepo(db);
        await runtime().redeliverPending();
        expect(repo.get("result-1")?.deliveredAt).not.toBeNull();
      }
      expect(delivered).toEqual(["result-1"]);
      expect(transcriptRoles(dataDir).filter((role) => role === "user")).toHaveLength(1);
      expect(transcriptRoles(dataDir).filter((role) => role === "assistant")).toHaveLength(1);
    } finally {
      await pool.disposeAll();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
