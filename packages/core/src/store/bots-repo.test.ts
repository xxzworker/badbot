import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BotsRepo, DEFAULT_BOT_SEED, parseCapabilities } from "./bots-repo.js";
import { DEFAULT_BOT_MODEL, OWNER_USER_ID } from "./constants.js";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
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

describe("BotsRepo", () => {
  it("seeds main/管家 once when empty", () => {
    const repo = new BotsRepo(freshDb());
    const seeded = repo.seedDefault(10);
    expect(seeded).toMatchObject({
      id: "main",
      name: "管家",
      avatar: null,
      persona: "",
      model: DEFAULT_BOT_MODEL,
      busyMode: "steer",
      quietHours: null,
      createdAt: 10,
      updatedAt: 10,
    });
    expect(repo.seedDefault(20)).toBeUndefined();
    expect(repo.list()).toHaveLength(1);
  });

  it("creates, updates and deletes bots under the owner user id", () => {
    const db = freshDb();
    const repo = new BotsRepo(db);
    const created = repo.create({
      id: "work",
      name: "工作",
      avatar: "📎",
      persona: "简短",
      model: "deepseek/deepseek-v4-pro",
      contextBudgetTokens: 64_000,
      busyMode: "queue",
      quietHours: { start: "23:00", end: "08:00" },
      createdAt: 1,
      updatedAt: 1,
    });
    expect(created.quietHours).toEqual({ start: "23:00", end: "08:00" });
    expect(created.contextBudgetTokens).toBe(64_000);
    expect(
      db.prepare("SELECT user_id FROM bots WHERE id = ?").get("work"),
    ).toEqual({ user_id: OWNER_USER_ID });

    const updated = repo.update("work", { name: "办公", persona: "更短", updatedAt: 2 });
    expect(updated?.name).toBe("办公");
    expect(updated?.persona).toBe("更短");
    expect(updated?.updatedAt).toBe(2);
    expect(updated?.model).toBe("deepseek/deepseek-v4-pro");
    expect(updated?.contextBudgetTokens).toBe(64_000);

    expect(repo.update("work", { contextBudgetTokens: 0 })?.contextBudgetTokens).toBe(0);
    expect(repo.update("work", { contextBudgetTokens: null })?.contextBudgetTokens).toBeNull();

    // null follows the global ModelSettings.thinkingLevel; a set level is kept per bot.
    expect(updated?.thinkingLevel).toBeNull();
    expect(repo.update("work", { thinkingLevel: "high" })?.thinkingLevel).toBe("high");
    expect(repo.update("work", { name: "办公" })?.thinkingLevel).toBe("high");
    expect(repo.update("work", { thinkingLevel: null })?.thinkingLevel).toBeNull();
    // A value this build does not know reads as "follow the default", not as a broken bot list.
    db.prepare("UPDATE bots SET thinking_level = 'turbo' WHERE id = ?").run("work");
    expect(repo.get("work")?.thinkingLevel).toBeNull();

    expect(repo.delete("work")).toBe(true);
    expect(repo.get("work")).toBeUndefined();
  });

  it("refuses a duplicate id", () => {
    const repo = new BotsRepo(freshDb());
    repo.create({ ...DEFAULT_BOT_SEED, createdAt: 1, updatedAt: 1 });
    expect(() => repo.create({ ...DEFAULT_BOT_SEED, createdAt: 2, updatedAt: 2 })).toThrow(
      /already exists/,
    );
  });
});

describe("BotsRepo capabilities", () => {
  it("defaults, merges patches and tolerates unknown json", () => {
    const repo = new BotsRepo(freshDb());
    const bot = repo.create({ id: "cap", name: "Cap" });
    expect(bot.capabilities).toEqual({ web: true, image: true, shell: true, mcp: true, memory: true });
    expect(repo.update("cap", { capabilities: { shell: false } })?.capabilities).toEqual({ web: true, image: true, shell: false, mcp: true, memory: true });
    expect(repo.update("cap", { capabilities: { web: false } })?.capabilities).toEqual({ web: false, image: true, shell: false, mcp: true, memory: true });
    expect(parseCapabilities('{"shell":"yes"}')).toEqual({ web: true, image: true, shell: true, mcp: true, memory: true });
    expect(parseCapabilities('{"memory":false}').memory).toBe(false);
  });
});
