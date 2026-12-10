import type { DatabaseSync } from "node:sqlite";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { BotsRepo } from "../store/bots-repo.js";
import { openDb } from "../store/db.js";
import { MemoriesRepo } from "../store/memories-repo.js";
import { migrate } from "../store/migrations.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createRecallMemoryTool } from "./recall-memory-tool.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";
const openDbs: DatabaseSync[] = [];
const ctx = {} as ExtensionToolContext;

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

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("");
}

async function recall(
  db: DatabaseSync,
  params: {
    query: string;
    limit?: number;
    kind?: "note" | "journal";
    scope?: "user" | "bot";
  },
): Promise<string> {
  const [tool] = createRecallMemoryTool({ store: db, botId: "main", dataDir: NO_BODIES });
  if (tool === undefined) throw new Error("missing recall_memory tool");
  const args: {
    query: string;
    limit?: number;
    kind?: "note" | "journal";
    scope?: "user" | "bot";
  } = { query: params.query };
  if (params.limit !== undefined) args.limit = params.limit;
  if (params.kind !== undefined) args.kind = params.kind;
  if (params.scope !== undefined) args.scope = params.scope;
  const result = await tool.execute("t1", args, undefined, undefined, ctx);
  return textOf(result);
}

describe("recall_memory tool", () => {
  it("finds an old journal, shows its date, type, scope and author", async () => {
    const db = freshDb();
    new BotsRepo(db).create({ id: "work", name: "工作助手" });
    const repo = new MemoriesRepo(db);
    repo.create({
      scope: "user",
      text: "敲定了发布计划",
      kind: "journal",
      authorBotId: "work",
      createdAt: new Date(2026, 10, 6, 12).getTime(),
    });

    const text = await recall(db, { query: "发布计划" });
    expect(text).toContain("<memory-context>");
    expect(text).toContain("2026-11-06 · 日志 · 共享 · 工作助手记下");
    expect(text).toContain("敲定了发布计划");
    expect(text).toContain("不是新的用户输入");
  });

  it("ranks rows by how many query words they share", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({
      scope: "user",
      text: "发布节奏",
      kind: "journal",
      createdAt: 200,
    });
    repo.create({
      scope: "user",
      text: "发布计划和验收",
      kind: "journal",
      createdAt: 100,
    });

    const text = await recall(db, { query: "发布计划" });
    expect(text.indexOf("发布计划和验收")).toBeLessThan(text.indexOf("发布节奏"));
  });

  it("never returns another bot's own memories, but shared ones are visible", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "bot", botId: "other", text: "其他助手的私房笔记" });
    repo.create({ scope: "user", text: "共享的老陈偏好" });

    const text = await recall(db, { query: "老陈" });
    expect(text).toContain("共享的老陈偏好");
    expect(text).not.toContain("其他助手的私房笔记");
  });

  it("filters by kind and scope", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "user", text: "发布计划笔记", kind: "note" });
    repo.create({
      scope: "bot",
      botId: "main",
      text: "发布计划日志",
      kind: "journal",
    });

    const journals = await recall(db, { query: "发布计划", kind: "journal", scope: "bot" });
    expect(journals).toContain("发布计划日志");
    expect(journals).not.toContain("发布计划笔记");
    expect(journals).toContain("本助手");
  });

  it("omits the author label when the bot no longer exists", async () => {
    const db = freshDb();
    new MemoriesRepo(db).create({
      scope: "user",
      text: "发布计划已定",
      kind: "journal",
      authorBotId: "deleted-bot",
    });

    const text = await recall(db, { query: "发布计划" });
    expect(text).toContain("共享");
    expect(text).not.toContain("记下");
  });

  it("finds the oldest of ten journals, even though it left the prompt", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    for (let i = 0; i < 10; i += 1) {
      repo.create({
        scope: "bot",
        botId: "main",
        text: `日志条目${String(i)} 内容`,
        kind: "journal",
        createdAt: i + 1,
      });
    }

    const text = await recall(db, { query: "日志条目0" });
    expect(text).toContain("日志条目0 内容");
    expect(text).toContain("本助手");
  });

  it("does not write anything", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "user", text: "发布计划" });
    const before = repo.list();
    await recall(db, { query: "发布" });
    expect(repo.list()).toEqual(before);
  });

  it("caps the limit and reports no matches", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    for (let i = 0; i < 3; i += 1) {
      repo.create({ scope: "user", text: `发布计划${String(i)}` });
    }
    const limited = await recall(db, { query: "发布计划", limit: 2 });
    expect(limited.split("\n").filter((line) => /^\d+\./.test(line))).toHaveLength(2);
    const none = await recall(db, { query: "完全不存在的词" });
    expect(none).toContain("没有找到匹配的记忆");
  });

  it("tells the model when to recall and what to do instead", () => {
    const [tool] = createRecallMemoryTool({ store: freshDb(), botId: "main", dataDir: NO_BODIES });
    const description = tool?.description ?? "";
    // Memory first: recall the facts that aged out of the prompt, do not re-ask the user.
    expect(description).toMatch(/淡出提示词的旧日志/);
    expect(description).toMatch(/不要重复问/);
    // Only the literal wording needs the transcript, and writes go through memory.
    expect(description).toMatch(/要写入或删除用 memory/);
    expect(description).toMatch(/需要当时的原话时，再用 session_search/);
    expect(description).toContain("不是新用户输入");
  });
});
