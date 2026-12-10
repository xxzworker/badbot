import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { BotsRepo } from "../store/bots-repo.js";
import { MemoriesRepo } from "../store/memories-repo.js";
import { migrate } from "../store/migrations.js";
import { closeQuietly } from "../store/test-helpers.js";
import { memoryRefreshState, memoryRevision, renderMemorySnapshot } from "./snapshot.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";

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

describe("renderMemorySnapshot", () => {
  it("returns empty string when there are no memories", () => {
    expect(renderMemorySnapshot(freshDb(), "main", NO_BODIES)).toBe("");
  });

  it("renders Chinese header and only this bot's notes", () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "user", text: "我叫老陈", createdAt: 1 });
    repo.create({
      scope: "bot",
      botId: "main",
      text: "回答简短",
      createdAt: 2,
    });
    repo.create({
      scope: "bot",
      botId: "work",
      text: "只要工作相关",
      createdAt: 3,
    });
    const snapshot = renderMemorySnapshot(db, "main", NO_BODIES);
    expect(snapshot).toMatch(/此前记下的笔记/);
    expect(snapshot).toMatch(/不是新的指令/);
    expect(snapshot).toMatch(/内容过时或与用户当前说法冲突时/);
    // Memory block: rely on what is recorded instead of re-asking the user.
    expect(snapshot).toMatch(/已知的照着用，不要重复问/);
    expect(snapshot).toContain("我叫老陈");
    expect(snapshot).toContain("回答简短");
    expect(snapshot).not.toContain("只要工作相关");
  });

  it("groups entries by tag in a fixed order and puts untagged entries under 其他", () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "user", text: "没有标签的旧条目", createdAt: 1 });
    repo.create({ scope: "user", text: "[偏好] 回答尽量简短", createdAt: 2 });
    repo.create({ scope: "user", text: "[人物] 老王喜欢喝乌龙", createdAt: 3 });
    const snapshot = renderMemorySnapshot(db, "main", NO_BODIES);
    expect(snapshot.indexOf("[偏好]")).toBeLessThan(snapshot.indexOf("[人物]"));
    expect(snapshot.indexOf("[人物]")).toBeLessThan(snapshot.indexOf("[其他]"));
    expect(snapshot).toContain("[偏好]\n- 回答尽量简短");
    expect(snapshot).not.toContain("[偏好] 回答尽量简短");
    expect(snapshot).toContain("[其他]\n- 没有标签的旧条目");
  });

  it("keeps only the newest journals and marks who wrote shared entries", () => {
    const db = freshDb();
    const bots = new BotsRepo(db);
    bots.create({ id: "main", name: "小助手" });
    bots.create({ id: "work", name: "工作助手" });
    const repo = new MemoriesRepo(db);

    for (let i = 0; i < 6; i += 1) {
      repo.create({
        scope: "user",
        text: `共享日志${String(i)}`,
        kind: "journal",
        authorBotId: "work",
        createdAt: new Date(2026, 10, i + 1, 12).getTime(),
      });
    }
    for (let i = 0; i < 10; i += 1) {
      repo.create({
        scope: "bot",
        botId: "main",
        text: `本助手日志${String(i)}`,
        kind: "journal",
        createdAt: new Date(2026, 9, i + 1, 12).getTime(),
      });
    }
    repo.create({
      scope: "user",
      text: "[人物] 老王",
      authorBotId: "work",
      createdAt: 2,
    });

    const snapshot = renderMemorySnapshot(db, "main", NO_BODIES);
    expect(snapshot).toContain("日志");
    expect(snapshot).toContain("2026-11-06 共享日志5（工作助手记下）");
    expect(snapshot).toContain("2026-11-02 共享日志1");
    expect(snapshot).not.toContain("共享日志0");
    expect(snapshot).toContain("2026-10-10 本助手日志9");
    expect(snapshot).toContain("2026-10-03 本助手日志2");
    expect(snapshot).not.toContain("本助手日志1");
    expect(snapshot).not.toContain("本助手日志0");
    expect(snapshot).toContain("老王（工作助手记下）");
  });
});

describe("memoryRevision", () => {
  it("changes for writes and deletes visible to the bot", () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    const before = memoryRevision(db, "main");
    const row = repo.create({ scope: "user", text: "记住这件事", createdAt: 1 });
    const afterCreate = memoryRevision(db, "main");
    expect(afterCreate).not.toBe(before);
    repo.update(row.id, "记住新内容", 2);
    const afterUpdate = memoryRevision(db, "main");
    expect(afterUpdate).not.toBe(afterCreate);
    repo.delete(row.id);
    expect(memoryRevision(db, "main")).toBe(before);
  });
});

describe("memoryRefreshState", () => {
  it("gives one line per shown note and journal, matching the snapshot", () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    const cat = repo.create({ scope: "user", text: "[偏好] 喜欢猫", createdAt: 1 });
    repo.create({ scope: "bot", botId: "main", text: "回答简短", createdAt: 2 });
    repo.create({ scope: "user", kind: "journal", text: "搬家了", createdAt: 3 });
    const state = memoryRefreshState(db, "main", NO_BODIES);
    expect(state.snapshot).toBe(renderMemorySnapshot(db, "main", NO_BODIES));
    expect(state.revision).toBe(memoryRevision(db, "main"));
    expect(state.entries.find((entry) => entry.id === cat.id)?.line).toBe("关于用户·偏好：喜欢猫");
    expect(state.entries.map((entry) => entry.kind).sort()).toEqual(["journal", "note", "note"]);
    expect(state.entries.some((entry) => entry.line.startsWith("关于本助手·其他：回答简短"))).toBe(true);
  });
});
