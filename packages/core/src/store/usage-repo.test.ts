import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { daysAgoDate, localDateOf, UsageRepo } from "./usage-repo.js";
import { closeQuietly } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

describe("UsageRepo", () => {
  it("accumulates tokens and cost for the same day/bot/model", () => {
    const repo = new UsageRepo(freshDb());
    repo.add({
      date: "2026-10-28",
      botId: "main",
      model: "deepseek/deepseek-flash",
      turns: 1,
      images: 2,
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 2,
      costUsd: 0.01,
    });
    const second = repo.add({
      date: "2026-10-28",
      botId: "main",
      model: "deepseek/deepseek-flash",
      inputTokens: 5,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 6,
      costUsd: 0.02,
    });
    expect(second).toEqual({
      date: "2026-10-28",
      botId: "main",
      model: "deepseek/deepseek-flash",
      turns: 2,
      images: 2,
      inputTokens: 15,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 6,
      costUsd: 0.03,
    });
  });

  it("accumulates pictures independently of turns", () => {
    const repo = new UsageRepo(freshDb());
    repo.add({ date: "2026-10-28", botId: "main", model: "image-model", turns: 0, images: 2 });
    expect(repo.add({ date: "2026-10-28", botId: "main", model: "image-model", turns: 0, images: 3 })).toMatchObject({
      turns: 0,
      images: 5,
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("lists rows on or after a date and formats local dates", () => {
    const repo = new UsageRepo(freshDb());
    repo.add({ date: "2026-10-01", botId: "main", model: "m", inputTokens: 1 });
    repo.add({ date: "2026-10-10", botId: "work", model: "m", inputTokens: 2 });
    expect(repo.listSince("2026-10-05").map((row) => row.date)).toEqual(["2026-10-10"]);
    expect(localDateOf(Date.UTC(2026, 0, 2, 0, 0, 0))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const now = Date.UTC(2026, 10, 15, 0, 0, 0);
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    expect(daysAgoDate(7, now)).toBe(localDateOf(sevenDaysAgo.getTime()));
    expect(daysAgoDate(0, now)).toBe(localDateOf(now));
  });

  it("uses the local calendar date at 02:00 in Shanghai", () => {
    const previousTimezone = process.env.TZ;
    try {
      process.env.TZ = "Asia/Shanghai";
      const now = new Date(2026, 10, 15, 2, 0).getTime();
      expect(daysAgoDate(0, now)).toBe(localDateOf(now));
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });
});
