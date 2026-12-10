import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BotView, JobView, WakeupListResult } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  apiJson,
  bootstrapAuth,
  ChaosWs,
  chatHistory,
  makeTempDataDir,
  removeDir,
  sleep,
  startServer,
  waitFor,
  type ServerHandle,
} from "./harness.js";

/**
 * Timers fall due while the server is down. On restart each overdue timer
 * starts its own background job (not one merged [WAKEUP] follow-up).
 *
 * The fake model can only schedule with in="1h", so the test stops the server
 * gracefully and rewrites timers.due_at in SQLite to simulate elapsed time.
 */

const LATE_BY_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;

function withDb(dataDir: string, fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(join(dataDir, "pibot.db"));
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function movePendingTimersIntoThePast(dataDir: string): number {
  let changes = 0;
  withDb(dataDir, (db) => {
    const result = db
      .prepare("UPDATE timers SET due_at = ? WHERE status = 'pending'")
      .run(Date.now() - LATE_BY_MS);
    changes = Number(result.changes);
  });
  return changes;
}

async function waitIdle(ws: ChaosWs, label: string): Promise<void> {
  await waitFor(
    label,
    async () => {
      const result = await ws.request({ type: "bots.list" });
      if (result?.type !== "bots.list") return undefined;
      const main: BotView | undefined = result.bots.find((bot) => bot.id === "main");
      return main?.state === "idle" ? main : undefined;
    },
    20_000,
  );
}

describe("chaos: timer catch-up after downtime", () => {
  let handle: ServerHandle | undefined;
  let ws: ChaosWs | undefined;
  let dataDir: string | undefined;

  afterEach(async () => {
    ws?.close();
    ws = undefined;
    await handle?.stop();
    handle = undefined;
    if (dataDir !== undefined) {
      await removeDir(dataDir);
      dataDir = undefined;
    }
  });

  it("starts one job per overdue timer after restart", async () => {
    dataDir = await makeTempDataDir("timers");
    const first = await startServer({ dataDir });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    ws = await ChaosWs.connect(first.baseUrl, token);

    const firstSend = await ws.request({ type: "chat.send", botId: "main", text: "提醒 检查部署" });
    expect(firstSend.type).toBe("ack");
    await waitFor(
      "first wakeup stored",
      async () => {
        const result = await apiJson<WakeupListResult>(first.baseUrl, token, "/api/v1/bots/main/wakeups");
        return result.wakeups.length === 1 ? result : undefined;
      },
      20_000,
    );
    await waitIdle(ws, "bot idle after first reminder");

    const secondSend = await ws.request({ type: "chat.send", botId: "main", text: "提醒 检查备份" });
    expect(secondSend.type).toBe("ack");
    await waitFor(
      "second wakeup stored",
      async () => {
        const result = await apiJson<WakeupListResult>(first.baseUrl, token, "/api/v1/bots/main/wakeups");
        return result.wakeups.length === 2 ? result : undefined;
      },
      20_000,
    );

    const notes = (
      await apiJson<WakeupListResult>(first.baseUrl, token, "/api/v1/bots/main/wakeups")
    ).wakeups.map((wakeup) => wakeup.note);
    expect(notes).toEqual(["检查部署", "检查备份"]);
    await waitIdle(ws, "bot idle after second reminder");

    ws.close();
    ws = undefined;
    await first.stop();

    expect(movePendingTimersIntoThePast(dataDir)).toBe(2);

    const second = await startServer({ dataDir });
    handle = second;
    const ws2 = await ChaosWs.connect(second.baseUrl, token);
    ws = ws2;

    const routineJobs = await waitFor(
      "one routine job per timer",
      async () => {
        const result = await apiJson<{ jobs: JobView[] }>(second.baseUrl, token, "/api/v1/bots/main/jobs");
        const routines = result.jobs.filter((job) => job.title.startsWith("定时任务："));
        return routines.length >= 2 && routines.every((job) => job.status === "succeeded")
          ? routines
          : undefined;
      },
      40_000,
    );
    expect(routineJobs.map((job) => job.title).sort()).toEqual(["定时任务：检查备份", "定时任务：检查部署"]);

    const empty = await apiJson<WakeupListResult>(second.baseUrl, token, "/api/v1/bots/main/wakeups");
    expect(empty.wakeups).toEqual([]);

    await sleep(6_000);
    const later = await apiJson<{ jobs: JobView[] }>(second.baseUrl, token, "/api/v1/bots/main/jobs");
    expect(later.jobs.filter((job) => job.title.startsWith("定时任务：")).length).toBe(routineJobs.length);
    const history = await chatHistory(ws2, "main");
    expect(new Set(history.messages.map((message) => message.id)).size).toBe(history.messages.length);
  }, 70_000);

  it("does not re-run a timer that already fired if the server restarts mid-job", async () => {
    dataDir = await makeTempDataDir("timers-mid");
    const first = await startServer({ dataDir });
    handle = first;
    const { token } = await bootstrapAuth(first.baseUrl);
    ws = await ChaosWs.connect(first.baseUrl, token);

    const send = await ws.request({ type: "chat.send", botId: "main", text: "提醒 盯着部署" });
    expect(send.type).toBe("ack");
    await waitFor(
      "wakeup stored",
      async () => {
        const result = await apiJson<WakeupListResult>(first.baseUrl, token, "/api/v1/bots/main/wakeups");
        return result.wakeups.length === 1 ? result : undefined;
      },
      20_000,
    );
    await waitIdle(ws, "bot idle after create");

    ws.close();
    ws = undefined;
    await first.stop();

    withDb(dataDir, (db) => {
      db.prepare(
        "UPDATE timers SET due_at = ?, repeat_ms = ? WHERE status = 'pending'",
      ).run(Date.now() - 1_000, HOUR_MS);
    });

    const second = await startServer({ dataDir });
    handle = second;

    const afterFire = await waitFor(
      "timer advanced after fire",
      async () => {
        const result = await apiJson<WakeupListResult>(second.baseUrl, token, "/api/v1/bots/main/wakeups");
        const row = result.wakeups[0];
        if (row === undefined || row.lastFiredAt === undefined) return undefined;
        if (row.at <= Date.now() + 60_000) return undefined;
        return row;
      },
      25_000,
    );
    const firedAt = afterFire.lastFiredAt;
    const nextAt = afterFire.at;
    expect(firedAt).toBeDefined();
    expect(nextAt).toBeGreaterThan(Date.now() + 60_000);

    await second.stop();

    const third = await startServer({ dataDir });
    handle = third;
    const ws3 = await ChaosWs.connect(third.baseUrl, token);
    ws = ws3;

    await sleep(6_000);
    const again = await apiJson<WakeupListResult>(third.baseUrl, token, "/api/v1/bots/main/wakeups");
    expect(again.wakeups).toHaveLength(1);
    expect(again.wakeups[0]?.lastFiredAt).toBe(firedAt);
    expect(again.wakeups[0]?.at).toBe(nextAt);
    expect(again.wakeups[0]?.at).toBeGreaterThan(Date.now());
  }, 70_000);
});
