import type { DatabaseSync } from "node:sqlite";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { MEMORY_ENTRY_MAX_CHARS, MEMORY_USER_MAX_CHARS } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { BotsRepo } from "../store/bots-repo.js";
import { MemoriesRepo } from "../store/memories-repo.js";
import { migrate } from "../store/migrations.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createMemoryTools } from "./memory-tool.js";
import { renderMemorySnapshot } from "./snapshot.js";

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

async function run(
  db: DatabaseSync,
  params: {
    action: "add" | "replace" | "remove";
    scope: "user" | "bot";
    text?: string;
    old_text?: string;
    kind?: "note" | "journal";
  },
  now = 1000,
): Promise<string> {
  const [tool] = createMemoryTools({ store: db, botId: "main", dataDir: NO_BODIES, now: () => now });
  if (tool === undefined) throw new Error("missing memory tool");
  const args: {
    action: "add" | "replace" | "remove";
    scope: "user" | "bot";
    text?: string;
    old_text?: string;
    kind?: "note" | "journal";
  } = { action: params.action, scope: params.scope };
  if (params.text !== undefined) args.text = params.text;
  if (params.old_text !== undefined) args.old_text = params.old_text;
  if (params.kind !== undefined) args.kind = params.kind;
  const result = await tool.execute("t1", args, undefined, undefined, ctx);
  return textOf(result);
}

describe("memory tool", () => {
  it("adds shared and own notes", async () => {
    const db = freshDb();
    expect(await run(db, { action: "add", scope: "user", text: "我叫老陈" })).toContain("已记住：我叫老陈");
    expect(await run(db, { action: "add", scope: "bot", text: "回答简短" })).toContain("已记住：回答简短");
    const repo = new MemoriesRepo(db);
    expect(repo.list("main").map((row) => [row.scope, row.text])).toEqual([["user", "我叫老陈"], ["bot", "回答简短"]]);
  });

  it("replaces and removes by unique old_text substring", async () => {
    const db = freshDb();
    await run(db, { action: "add", scope: "user", text: "喜欢喝茶" });
    const replaced = await run(db, {
      action: "replace",
      scope: "user",
      old_text: "喝茶",
      text: "喜欢喝咖啡",
    });
    expect(replaced).toContain("已更新记忆：喜欢喝咖啡");
    const removed = await run(db, {
      action: "remove",
      scope: "user",
      old_text: "咖啡",
    });
    expect(removed).toContain("已忘掉：喜欢喝咖啡");
    expect(new MemoriesRepo(db).list()).toEqual([]);
  });

  it("signs a shared memory with the bot that rewrote it", async () => {
    const db = freshDb();
    const bots = new BotsRepo(db);
    bots.create({ id: "main", name: "小助手" });
    bots.create({ id: "work", name: "工作助手" });
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "user", text: "[偏好] 喜欢喝茶", authorBotId: "work", createdAt: 1 });
    expect(renderMemorySnapshot(db, "main", NO_BODIES)).toContain("喜欢喝茶（工作助手记下）");

    await run(db, { action: "replace", scope: "user", old_text: "喝茶", text: "[偏好] 喜欢喝咖啡" });

    expect(repo.list("main")[0]?.authorBotId).toBe("main");
    const snapshot = renderMemorySnapshot(db, "main", NO_BODIES);
    expect(snapshot).toContain("喜欢喝咖啡（小助手记下）");
    expect(snapshot).not.toContain("工作助手记下");
  });

  it("rejects ambiguous old_text", async () => {
    const db = freshDb();
    await run(db, { action: "add", scope: "user", text: "喜欢喝茶" });
    await run(db, { action: "add", scope: "user", text: "喜欢散步" });
    const result = await run(db, {
      action: "remove",
      scope: "user",
      old_text: "喜欢",
    });
    expect(result).toMatch(/内容不同的记忆包含这段 old_text/);
    expect(new MemoriesRepo(db).list()).toHaveLength(2);
  });

  it("tells the model to delete or merge when the budget is full", async () => {
    const db = freshDb();
    const chunk = (i: number): string => String(i).padEnd(MEMORY_ENTRY_MAX_CHARS, "字");
    const n = Math.floor(MEMORY_USER_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS);
    for (let i = 0; i < n; i += 1) {
      await run(db, { action: "add", scope: "user", text: chunk(i) }, i);
    }
    const remaining = MEMORY_USER_MAX_CHARS - n * MEMORY_ENTRY_MAX_CHARS;
    if (remaining > 0) {
      await run(db, {
        action: "add",
        scope: "user",
        text: "字".repeat(remaining),
      });
    }
    const result = await run(db, { action: "add", scope: "user", text: "再记一条" });
    expect(result).toMatch(/已满/);
    expect(result).toMatch(/请先用 action=remove/);
    expect(result).toMatch(/现有条目/);
  });

  it("encodes the write discipline in the tool description", () => {
    const db = freshDb();
    const [tool] = createMemoryTools({ store: db, botId: "main", dataDir: NO_BODIES });
    const description = tool?.description ?? "";
    // When to save: learned facts go in without asking, and the reply mentions it in passing.
    expect(description).toMatch(/什么时候记/);
    expect(description).toMatch(/不必先问/);
    expect(description).toMatch(/顺口提一句/);
    expect(description).toMatch(/记住/);
    expect(description).toMatch(/以后都/);
    // Which type a fact belongs to, and that a fact outside every type is not saved.
    expect(description).toMatch(/关于主人的长期事实/);
    expect(description).toMatch(/kind=journal/);
    expect(description).toMatch(/一次性信息/);
    expect(description).toMatch(/不记/);
    // What never goes into memory.
    expect(description).toMatch(/密钥/);
    expect(description).toMatch(/验证码/);
    expect(description).toMatch(/邮箱/);
    expect(description).toMatch(/存在密钥里/);
    // How to correct or drop a fact.
    expect(description).toMatch(/replace 换成对的/);
    expect(description).toMatch(/recall_memory 找到再 remove/);
    expect(description).toMatch(/忘掉/);
    expect(description).toMatch(/冲突：怎么做本助手的活以本助手记忆为准/);
    expect(description).toMatch(/\[偏好\]/);
    expect(description).toMatch(/recall_memory/);
    expect(tool?.name).toBe("memory");
  });

  it("writes journals without spending the note budget and records the writer", async () => {
    const db = freshDb();
    const chunk = "字".repeat(MEMORY_ENTRY_MAX_CHARS - 1);
    const n = Math.ceil(MEMORY_USER_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS);
    for (let i = 0; i < n; i += 1) {
      await run(db, { action: "add", scope: "user", text: `${chunk}${String(i)}` }, i);
    }
    const result = await run(db, {
      action: "add",
      scope: "user",
      text: "今天完成了日志功能",
      kind: "journal",
    });
    expect(result).toContain("已记住");
    const repo = new MemoriesRepo(db);
    const journal = repo.list("main").find((row) => row.kind === "journal");
    expect(journal?.text).toBe("今天完成了日志功能");
    expect(journal?.authorBotId).toBe("main");
    expect(repo.usage().userChars).toBe(n * MEMORY_ENTRY_MAX_CHARS);
    expect(repo.usage().userChars).toBeLessThanOrEqual(MEMORY_USER_MAX_CHARS);
  });

  it("keeps bot-scope journals without an author", async () => {
    const db = freshDb();
    await run(db, {
      action: "add",
      scope: "bot",
      text: "今天整理了设置页",
      kind: "journal",
    });
    const journal = new MemoriesRepo(db).list("main")[0];
    expect(journal?.kind).toBe("journal");
    expect(journal?.authorBotId).toBeNull();
  });

  it("records a recurring journal event on each date", async () => {
    const db = freshDb();
    const args = { action: "add", scope: "bot", kind: "journal", text: "备份检查完成" } as const;
    const first = new Date(2026, 10, 1, 12).getTime();
    const second = new Date(2026, 10, 2, 12).getTime();
    await run(db, args, first);
    expect(await run(db, args, second)).toContain("已记住");
    const journals = new MemoriesRepo(db).list("main");
    expect(journals.map((row) => row.createdAt)).toEqual([first, second]);
    expect(journals.every((row) => row.kind === "journal")).toBe(true);
  });

  it("replaces and removes only the requested memory kind", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    repo.create({ id: "note", scope: "user", text: "部署完成" });
    repo.create({ id: "journal", scope: "user", kind: "journal", text: "部署完成" });
    await run(db, { action: "replace", scope: "user", kind: "journal", old_text: "部署完成", text: "部署通过验收" });
    expect(repo.get("note")?.text).toBe("部署完成");
    expect(repo.get("journal")?.text).toBe("部署通过验收");

    repo.update("journal", "部署完成");
    await run(db, { action: "remove", scope: "user", kind: "journal", old_text: "部署完成" });
    expect(repo.get("note")?.text).toBe("部署完成");
    expect(repo.get("journal")).toBeUndefined();
  });

  it("merges duplicate notes at the budget limit and rolls back invalid replacements", async () => {
    const db = freshDb();
    const repo = new MemoriesRepo(db);
    const duplicate = "原".repeat(100);
    repo.create({ id: "first", scope: "user", text: duplicate, createdAt: 1 });
    repo.create({ id: "second", scope: "user", text: duplicate, createdAt: 2 });
    let remaining = MEMORY_USER_MAX_CHARS - 200;
    while (remaining > 0) {
      const chars = Math.min(remaining, MEMORY_ENTRY_MAX_CHARS);
      repo.create({ scope: "user", text: "别".repeat(chars) });
      remaining -= chars;
    }
    const before = repo.list();
    await run(db, { action: "replace", scope: "user", old_text: duplicate, text: "" });
    expect(repo.list()).toEqual(before);

    const replacement = "新".repeat(200);
    expect(await run(db, { action: "replace", scope: "user", old_text: duplicate, text: replacement })).toContain("已更新记忆 2 条重复");
    expect(repo.get("first")?.text).toBe(replacement);
    expect(repo.get("second")).toBeUndefined();
    expect(repo.usage().userChars).toBe(MEMORY_USER_MAX_CHARS);
  });

  it("asks the model to consolidate once a scope passes 80%", async () => {
    const db = freshDb();
    const chunk = "字".repeat(MEMORY_ENTRY_MAX_CHARS - 1);
    for (let i = 0; i < 4; i += 1) {
      const text = await run(db, { action: "add", scope: "user", text: `${chunk}${String(i)}` }, i);
      expect(text).not.toContain("请合并重复条目");
    }
    const over = await run(db, { action: "add", scope: "user", text: `${chunk}5` });
    expect(over).toContain("请合并重复条目");
  });

  it("writes persist to the database immediately", async () => {
    const db = freshDb();
    const result = await run(db, {
      action: "add",
      scope: "user",
      text: "用户喜欢简洁的回复",
    });
    expect(result).toMatch(/已记住/);
    const repo = new MemoriesRepo(db);
    const list = repo.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.text).toBe("用户喜欢简洁的回复");
  });
});
