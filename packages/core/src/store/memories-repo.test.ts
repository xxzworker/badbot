import type { DatabaseSync } from "node:sqlite";
import { MEMORY_BOT_MAX_CHARS, MEMORY_ENTRY_MAX_CHARS, MEMORY_USER_MAX_CHARS } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { OWNER_USER_ID } from "./constants.js";
import { openDb } from "./db.js";
import { JOURNAL_KEEP_ENTRIES, JOURNAL_KEEP_MS, MemoriesRepo, MemoryWriteError } from "./memories-repo.js";
import { migrate } from "./migrations.js";
import { closeQuietly } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];

function freshRepo(): MemoriesRepo {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return new MemoriesRepo(db);
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

describe("MemoriesRepo", () => {
  it("creates user and bot memories under the owner user id", () => {
    const db = openDb(":memory:");
    migrate(db);
    openDbs.push(db);
    const repo = new MemoriesRepo(db);
    const user = repo.create({
      id: "u1",
      scope: "user",
      text: "我叫老陈",
      createdAt: 10,
    });
    const bot = repo.create({
      id: "b1",
      scope: "bot",
      botId: "main",
      text: "回答简短",
      createdAt: 11,
    });
    expect(user).toMatchObject({
      id: "u1",
      scope: "user",
      botId: null,
      text: "我叫老陈",
      createdAt: 10,
      updatedAt: 10,
    });
    expect(bot.botId).toBe("main");
    expect(db.prepare("SELECT user_id FROM memories WHERE id = ?").get("u1")).toEqual({
      user_id: OWNER_USER_ID,
    });
    expect(repo.list("main").map((row) => row.id)).toEqual(["u1", "b1"]);
    expect(repo.list("other").map((row) => row.id)).toEqual(["u1"]);
  });

  it("updates and deletes a row", () => {
    const repo = freshRepo();
    repo.create({ id: "u1", scope: "user", text: "旧", createdAt: 1 });
    const updated = repo.update("u1", "新", 2);
    expect(updated?.text).toBe("新");
    expect(updated?.updatedAt).toBe(2);
    expect(repo.delete("u1")).toBe(true);
    expect(repo.get("u1")).toBeUndefined();
  });

  it("re-signs a shared entry only when a bot edits it", () => {
    const repo = freshRepo();
    repo.create({ id: "u1", scope: "user", text: "旧", authorBotId: "a", createdAt: 1 });
    repo.create({ id: "b1", scope: "bot", botId: "a", text: "旧", createdAt: 1 });
    expect(repo.update("u1", "主人改的", 2)?.authorBotId).toBe("a");
    expect(repo.update("u1", "b 改的", 3, "b")?.authorBotId).toBe("b");
    // A bot's own notes never carry an author.
    expect(repo.update("b1", "新", 4, "b")?.authorBotId).toBeNull();
  });

  it("refuses an entry over MEMORY_ENTRY_MAX_CHARS", () => {
    const repo = freshRepo();
    expect(() =>
      repo.create({
        scope: "user",
        text: "字".repeat(MEMORY_ENTRY_MAX_CHARS + 1),
      }),
    ).toThrow(MemoryWriteError);
    try {
      repo.create({
        scope: "user",
        text: "字".repeat(MEMORY_ENTRY_MAX_CHARS + 1),
      });
    } catch (error) {
      expect(error).toBeInstanceOf(MemoryWriteError);
      expect((error as MemoryWriteError).code).toBe("validation");
    }
  });

  it("refuses user-scope writes that exceed MEMORY_USER_MAX_CHARS", () => {
    const repo = freshRepo();
    const chunk = "字".repeat(MEMORY_ENTRY_MAX_CHARS);
    const n = Math.floor(MEMORY_USER_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS);
    for (let i = 0; i < n; i += 1) {
      repo.create({ scope: "user", text: chunk, createdAt: i });
    }
    const remaining = MEMORY_USER_MAX_CHARS - n * MEMORY_ENTRY_MAX_CHARS;
    if (remaining > 0) {
      repo.create({ scope: "user", text: "字".repeat(remaining) });
    }
    expect(repo.usage().userChars).toBe(MEMORY_USER_MAX_CHARS);
    try {
      repo.create({ scope: "user", text: "再加一条" });
      expect.fail("expected memory_full");
    } catch (error) {
      expect(error).toBeInstanceOf(MemoryWriteError);
      expect((error as MemoryWriteError).code).toBe("memory_full");
    }
  });

  it("refuses bot-scope writes that exceed MEMORY_BOT_MAX_CHARS", () => {
    const repo = freshRepo();
    const chunk = "字".repeat(MEMORY_ENTRY_MAX_CHARS);
    const n = Math.floor(MEMORY_BOT_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS);
    for (let i = 0; i < n; i += 1) {
      repo.create({
        scope: "bot",
        botId: "main",
        text: chunk,
        createdAt: i,
      });
    }
    const remaining = MEMORY_BOT_MAX_CHARS - n * MEMORY_ENTRY_MAX_CHARS;
    if (remaining > 0) {
      repo.create({
        scope: "bot",
        botId: "main",
        text: "字".repeat(remaining),
      });
    }
    expect(repo.usage().botChars["main"]).toBe(MEMORY_BOT_MAX_CHARS);
    expect(() =>
      repo.create({ scope: "bot", botId: "main", text: "再加" }),
    ).toThrow(/已满/);
  });

  it("counts and enforces the memory budget for a bot named constructor", () => {
    const repo = freshRepo();
    let remaining = MEMORY_BOT_MAX_CHARS;
    while (remaining > 0) {
      const chars = Math.min(remaining, MEMORY_ENTRY_MAX_CHARS);
      repo.create({ scope: "bot", botId: "constructor", text: "字".repeat(chars) });
      remaining -= chars;
    }

    expect(repo.usage().botChars["constructor"]).toBe(MEMORY_BOT_MAX_CHARS);
    expect(() => repo.create({ scope: "bot", botId: "constructor", text: "再加" })).toThrow(/已满/);
    expect(repo.usage().botChars["other"]).toBeUndefined();
  });

  it("findUniqueByOldText prefers exact match and rejects ambiguity", () => {
    const repo = freshRepo();
    repo.create({ id: "a", scope: "user", text: "喜欢喝茶", createdAt: 1 });
    repo.create({ id: "b", scope: "user", text: "喜欢散步", createdAt: 2 });
    expect(repo.findUniqueByOldText("user", null, "喜欢喝茶").id).toBe("a");
    expect(() => repo.findUniqueByOldText("user", null, "喜欢")).toThrow(MemoryWriteError);
    try {
      repo.findUniqueByOldText("user", null, "喜欢");
    } catch (error) {
      expect((error as MemoryWriteError).code).toBe("ambiguous");
    }
    expect(() => repo.findUniqueByOldText("user", null, "不存在")).toThrow(/没有找到/);
  });
});

describe("saveNotes", () => {
  it("drops the removed notes and adds the new lines in order, leaving everything else", () => {
    const repo = freshRepo();
    repo.create({ id: "keep", scope: "user", text: "[偏好] 回答简短", createdAt: 1 });
    repo.create({ id: "old", scope: "user", text: "[人物] 叫我小陈", createdAt: 2 });
    repo.create({ id: "journal", scope: "user", text: "定了发布计划", kind: "journal", createdAt: 3 });
    repo.create({ id: "bot", scope: "bot", botId: "main", text: "[项目] 负责周报", createdAt: 4 });

    repo.saveNotes("user", null, ["old", "journal", "bot", "missing"], ["[人物] 叫我老陈", "[约定] 周五不开会"], 100);

    expect(repo.list().map((row) => [row.id === "keep" || row.id === "journal" || row.id === "bot" ? row.id : "new", row.text])).toEqual([
      ["keep", "[偏好] 回答简短"],
      ["journal", "定了发布计划"],
      ["new", "[人物] 叫我老陈"],
      ["new", "[约定] 周五不开会"],
      ["bot", "[项目] 负责周报"],
    ]);
  });

  it("changes nothing when the result would not fit", () => {
    const repo = freshRepo();
    repo.create({ id: "a", scope: "bot", botId: "main", text: "字".repeat(MEMORY_ENTRY_MAX_CHARS), createdAt: 1 });
    const lines = Array.from({ length: Math.ceil(MEMORY_BOT_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS) }, () => "字".repeat(MEMORY_ENTRY_MAX_CHARS));

    expect(() => repo.saveNotes("bot", "main", ["a"], lines, 100)).toThrow(MemoryWriteError);
    expect(repo.list("main").map((row) => row.id)).toEqual(["a"]);
  });
});

describe("journal retention", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("keeps the newest entries per scope and drops ones past 90 days, never notes", () => {
    const repo = freshRepo();
    const start = 1_000 * DAY;
    repo.create({ id: "old-note", scope: "user", text: "很久以前的笔记", createdAt: 1 });
    repo.create({ id: "stale", scope: "user", kind: "journal", text: "三个月前", createdAt: start - JOURNAL_KEEP_MS - 1 });
    repo.create({ id: "other-bot", scope: "bot", botId: "work", kind: "journal", text: "别的助手", createdAt: start - 5 });
    for (let index = 0; index < JOURNAL_KEEP_ENTRIES + 3; index += 1) {
      repo.create({ id: `j${String(index)}`, scope: "bot", botId: "main", kind: "journal", text: `第${String(index)}件事`, createdAt: start + index });
    }
    repo.create({ id: "fresh", scope: "user", kind: "journal", text: "今天", createdAt: start });

    const main = repo.list("main").filter((row) => row.scope === "bot" && row.kind === "journal");
    expect(main).toHaveLength(JOURNAL_KEEP_ENTRIES);
    expect(main.some((row) => row.id === "j0" || row.id === "j2")).toBe(false);
    expect(main.some((row) => row.id === "j3")).toBe(true);
    expect(repo.get("stale")).toBeUndefined();
    expect(repo.get("fresh")).toBeDefined();
    expect(repo.get("old-note")).toBeDefined();
    expect(repo.get("other-bot")).toBeDefined();
  });

  it("leaves a journal within both limits alone", () => {
    const repo = freshRepo();
    repo.create({ id: "a", scope: "user", kind: "journal", text: "上周", createdAt: 100 * DAY });
    expect(repo.pruneJournals("user", null, 100 * DAY + 7 * DAY)).toBe(0);
    expect(repo.pruneJournals("user", null, 100 * DAY + JOURNAL_KEEP_MS + 1)).toBe(1);
  });
});
