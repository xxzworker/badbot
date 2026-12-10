import type { DatabaseSync } from "node:sqlite";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_USER_MAX_CHARS,
} from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { MemoriesRepo } from "../store/memories-repo.js";
import { migrate } from "../store/migrations.js";
import { SearchIndex } from "../store/search-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createMemoryTools } from "./memory-tool.js";
import { createRecallMemoryTool } from "./recall-memory-tool.js";
import { createSearchTools } from "./search-tool.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";

/**
 * qa-memory-mcp: edge cases of the memory notes/journal and of session/recall search.
 * Every assertion here records what the code does today; findings live in
 * the internal QA report.
 */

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

interface MemoryArgs {
  action: "add" | "replace" | "remove";
  scope: "user" | "bot";
  text?: string;
  old_text?: string;
  kind?: "note" | "journal";
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

async function memory(db: DatabaseSync, args: MemoryArgs, now = 1_000, botId = "main"): Promise<string> {
  const [tool] = createMemoryTools({ store: db, botId, dataDir: NO_BODIES, now: () => now });
  if (tool === undefined) throw new Error("missing memory tool");
  const result = await tool.execute("t1", args, undefined, undefined, ctx);
  return textOf(result);
}

async function recall(db: DatabaseSync, query: string, botId = "main"): Promise<string> {
  const [tool] = createRecallMemoryTool({ store: db, botId, dataDir: NO_BODIES });
  if (tool === undefined) throw new Error("missing recall_memory tool");
  const result = await tool.execute("t1", { query }, undefined, undefined, ctx);
  return textOf(result);
}

async function sessionSearch(db: DatabaseSync, query: string, botId = "main"): Promise<string> {
  const [tool] = createSearchTools({ store: db, botId });
  if (tool === undefined) throw new Error("missing session_search tool");
  const result = await tool.execute("t1", { query }, undefined, undefined, ctx);
  return textOf(result);
}

const add = (text: string, extra: Partial<MemoryArgs> = {}): MemoryArgs => ({
  action: "add",
  scope: "user",
  text,
  ...extra,
});

describe("memory: 超长条目", () => {
  it("rejects an entry over the cap with a Chinese hint and writes nothing", async () => {
    const db = freshDb();
    const tooLong = "很".repeat(MEMORY_ENTRY_MAX_CHARS + 1);
    const text = await memory(db, add(tooLong));

    expect(text).toContain(`单条记忆不能超过 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`);
    // the tool answers with guidance instead of throwing: the model can shorten and retry
    expect(text).not.toContain("Error");
    expect(new MemoriesRepo(db).list()).toHaveLength(0);
  });

  it("accepts exactly the cap", async () => {
    const db = freshDb();
    const exact = "字".repeat(MEMORY_ENTRY_MAX_CHARS);
    expect(await memory(db, add(exact))).toContain("已记住");
    expect(new MemoriesRepo(db).list()[0]?.text.length).toBe(MEMORY_ENTRY_MAX_CHARS);
  });

  it("counts characters the owner sees, so 300 emoji fit the 300-char cap", async () => {
    const db = freshDb();
    const emoji = "😀".repeat(MEMORY_ENTRY_MAX_CHARS); // 300 code points, 600 UTF-16 units
    // Fixed (qf-mcp-skills issue 13): the cap is in characters, not in UTF-16 units.
    expect(await memory(db, add(emoji))).toContain("已记住");
    expect(new MemoriesRepo(db).usage().userChars).toBe(MEMORY_ENTRY_MAX_CHARS);

    const over = await memory(db, add(`${emoji}😀`));
    expect(over).toContain("不能超过");
    expect(new MemoriesRepo(db).list()).toHaveLength(1);
  });

  it("rejects whitespace-only text and does not store a blank note", async () => {
    const db = freshDb();
    expect(await memory(db, add("   \n\t "))).toContain("记忆内容不能为空");
    expect(new MemoriesRepo(db).list()).toHaveLength(0);
  });
});

describe("memory: 重复写同一事实", () => {
  it("refuses to store the same fact twice", async () => {
    const db = freshDb();
    const fact = "主人的时区是 Asia/Shanghai";
    expect(await memory(db, add(fact))).toContain("已记住");
    // Fixed (qf-mcp-skills issue 4): the second add is not written, so it costs no budget.
    expect(await memory(db, add(fact))).toContain("这条已经记过了");

    const repo = new MemoriesRepo(db);
    expect(repo.list()).toHaveLength(1);
    expect(repo.usage().userChars).toBe(fact.length);
  });

  it("removes every identical copy written before the dedupe existed", async () => {
    const db = freshDb();
    const fact = "主人的时区是 Asia/Shanghai";
    const repo = new MemoriesRepo(db);
    // Two bots wrote the same shared fact; both rows are still in the table.
    repo.create({ scope: "user", text: fact, createdAt: 1 });
    repo.create({ scope: "user", text: fact, createdAt: 2 });
    expect(repo.list()).toHaveLength(2);

    const removed = await memory(db, {
      action: "remove",
      scope: "user",
      old_text: fact,
    });
    expect(removed).toContain("已忘掉 2 条重复：");
    expect(repo.list()).toHaveLength(0);
    expect(repo.usage().userChars).toBe(0);
  });

  it("replaces every identical copy with one entry", async () => {
    const db = freshDb();
    const fact = "主人的时区是 Asia/Shanghai";
    const repo = new MemoriesRepo(db);
    repo.create({ scope: "user", text: fact, createdAt: 1 });
    repo.create({ scope: "user", text: fact, createdAt: 2 });

    const replaced = await memory(db, {
      action: "replace",
      scope: "user",
      old_text: fact,
      text: "主人的时区是 UTC+8",
    });
    expect(replaced).toContain("已更新记忆 2 条重复：主人的时区是 UTC+8");
    expect(repo.list().map((row) => row.text)).toEqual(["主人的时区是 UTC+8"]);
  });

  it("stays ambiguous when two different notes share the substring", async () => {
    const db = freshDb();
    await memory(db, add("主人喜欢猫"));
    await memory(db, add("主人喜欢狗"));

    const removed = await memory(db, {
      action: "remove",
      scope: "user",
      old_text: "主人喜欢",
    });
    // Only identical text collapses; a real choice still asks the model to quote one entry.
    expect(removed).toContain("有 2 条内容不同的记忆包含这段 old_text");
    expect(new MemoriesRepo(db).list()).toHaveLength(2);
  });

  it("keeps a journal entry apart from a note with the same words", async () => {
    const db = freshDb();
    await memory(db, add("部署完成"));
    // The same sentence in the dated journal is a different fact (what happened today).
    expect(await memory(db, add("部署完成", { kind: "journal" }))).toContain("已记住");
    expect(new MemoriesRepo(db).list()).toHaveLength(2);
  });
});

describe("memory: 删除后再搜索", () => {
  it("drops a removed note from recall_memory and from the usage budget", async () => {
    const db = freshDb();
    await memory(db, add("主人不吃香菜"));
    expect(await recall(db, "香菜")).toContain("主人不吃香菜");

    const removed = await memory(db, {
      action: "remove",
      scope: "user",
      old_text: "香菜",
    });
    expect(removed).toContain("已忘掉：主人不吃香菜");
    expect(await recall(db, "香菜")).toContain("没有找到匹配的记忆");
    expect(new MemoriesRepo(db).usage().userChars).toBe(0);
  });

  it("reports a missing old_text as guidance, not as a crash", async () => {
    const db = freshDb();
    const text = await memory(db, {
      action: "remove",
      scope: "user",
      old_text: "从来没有记过的东西",
    });
    expect(text).toContain("没有找到包含这段 old_text 的记忆");
  });

  it("keeps session hits after archiving, but a re-index of the same id is idempotent", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "周三去杭州出差", createdAt: 1 });
    expect(await sessionSearch(db, "杭州")).toContain("周三去杭州出差");

    index.markBotArchived("main");
    const archived = await sessionSearch(db, "杭州");
    expect(archived).toContain("已归档");
    expect(index.search("杭州")).toHaveLength(1);

    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "周三去杭州出差", createdAt: 1 });
    expect(index.search("杭州")).toHaveLength(1);
  });

  it("does not index a blank or tool-only message", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "   ", createdAt: 1 });
    index.upsert({ botId: "main", messageId: "m2", role: "user", text: "", createdAt: 2 });
    expect(index.search("anything")).toEqual([]);
  });
});

describe("memory: 中英混合搜索", () => {
  function seed(): DatabaseSync {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({
      botId: "main",
      messageId: "m1",
      role: "user",
      text: "这次部署用 blue-green，先切 10% 流量",
      createdAt: 1,
    });
    index.upsert({
      botId: "main",
      messageId: "m2",
      role: "assistant",
      text: "Deployment finished; 已经切到 100%",
      createdAt: 2,
    });
    index.upsert({
      botId: "main",
      messageId: "m3",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 3,
    });
    return db;
  }

  it("finds Chinese, ASCII, mixed and full-width queries", async () => {
    const db = seed();
    expect(await sessionSearch(db, "部署")).toContain("blue-green");
    expect(await sessionSearch(db, "blue-green")).toContain("blue-green");
    expect(await sessionSearch(db, "部署 blue")).toContain("blue-green");
    expect(await sessionSearch(db, "deploy")).toContain("Deployment finished");
    // NFKC: full-width letters in the query match the half-width text
    expect(await sessionSearch(db, "ｄｅｐｌｏｙ")).toContain("Deployment finished");
    // ASCII prefix matching ("开会" is exact bigram, "meet" would only match English words)
    expect(await sessionSearch(db, "开会")).toContain("明天下午三点开会");
  });

  it("returns an empty, fenced answer for a query that matches nothing", async () => {
    const db = seed();
    const text = await sessionSearch(db, "kubernetes");
    expect(text).toContain("<memory-context>");
    expect(text).toContain("没有找到匹配的对话");
  });

  it("survives FTS/LIKE metacharacters in the query", async () => {
    const db = seed();
    const index = new SearchIndex(db);
    const nasty = ['"', "'", "*", "%", "_", "\\", "AND", "NEAR(", "a OR b", "(", ")", "--", "😀"];
    for (const query of nasty) {
      expect(() => index.search(query)).not.toThrow();
      await expect(sessionSearch(db, query)).resolves.toContain("<memory-context>");
    }
  });

  it("asks for a query instead of searching for an empty one", async () => {
    const db = seed();
    expect(await sessionSearch(db, "   ")).toBe("session_search 需要 query，或 from/to，或 around/before。");
  });

  it("recall_memory mixes Chinese and English tokens in the same query", async () => {
    const db = freshDb();
    await memory(db, add("发布流程：deploy 前先跑 pnpm test", { scope: "user" }));
    await memory(db, add("主人喜欢简短回答", { scope: "user" }));

    expect(await recall(db, "deploy")).toContain("pnpm test");
    expect(await recall(db, "发布 deploy")).toContain("pnpm test");
    expect(await recall(db, "DEPLOY")).toContain("pnpm test");
    expect(await recall(db, "简短")).toContain("主人喜欢简短回答");
    expect(await recall(db, "deploy")).not.toContain("简短回答");
  });

  it("recall_memory ranks more token hits first", async () => {
    const db = freshDb();
    await memory(db, add("部署用的是 blue-green 部署", { scope: "user" }), 1_000);
    await memory(db, add("部署脚本在 scripts/deploy.sh", { scope: "user" }), 2_000);
    const text = await recall(db, "部署 脚本");
    expect(text.indexOf("scripts/deploy.sh")).toBeLessThan(text.indexOf("blue-green"));
  });
});

describe("memory: 并发写入", () => {
  it("keeps the shared budget under the cap with parallel adds", async () => {
    const db = freshDb();
    const entry = "并".repeat(MEMORY_ENTRY_MAX_CHARS - 1); // 299 chars + index = 300, one fifth of 1500
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) => memory(db, add(`${entry}${String(index)}`))),
    );
    const accepted = results.filter((text) => text.includes("已记住")).length;
    const rejected = results.filter((text) => text.includes("记忆已满")).length;

    expect(accepted).toBe(Math.floor(MEMORY_USER_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS));
    expect(accepted + rejected).toBe(10);
    expect(new MemoriesRepo(db).usage().userChars).toBeLessThanOrEqual(MEMORY_USER_MAX_CHARS);
    expect(new MemoriesRepo(db).list()).toHaveLength(accepted);
  });

  it("indexes parallel distinct messages and repeated upserts of one id", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        Promise.resolve(
          index.upsert({
            botId: "main",
            messageId: `m${String(i)}`,
            role: "user",
            text: `并发测试第 ${String(i)} 条`,
            createdAt: i,
          }),
        ),
      ),
    );
    expect(index.search("并发测试", { limit: 100 })).toHaveLength(50);

    await Promise.all(
      Array.from({ length: 20 }, () =>
        Promise.resolve(
          index.upsert({ botId: "main", messageId: "same", role: "user", text: "同一条", createdAt: 1 }),
        ),
      ),
    );
    expect(index.search("同一条")).toHaveLength(1);
  });

  it("does not lose or duplicate notes written by two bots at once", async () => {
    const db = freshDb();
    await Promise.all([
      memory(db, add("共享：周三有例会", { scope: "user" }), 1_000, "main"),
      memory(db, add("共享：周五发版", { scope: "user" }), 1_001, "helper"),
      memory(db, add("本助手：回答简短", { scope: "bot" }), 1_002, "main"),
      memory(db, add("本助手：先说结论", { scope: "bot" }), 1_003, "helper"),
    ]);
    const repo = new MemoriesRepo(db);
    expect(repo.list("main").map((row) => row.text)).toEqual([
      "共享：周三有例会",
      "共享：周五发版",
      "本助手：回答简短",
    ]);
    expect(repo.list("helper").map((row) => row.text)).toEqual([
      "共享：周三有例会",
      "共享：周五发版",
      "本助手：先说结论",
    ]);
  });
});

describe("memory: 参数错误的返回语言", () => {
  it("returns Chinese guidance (not an exception) for an out-of-enum scope/kind", async () => {
    const db = freshDb();
    const [tool] = createMemoryTools({ store: db, botId: "main", dataDir: NO_BODIES });
    if (tool === undefined) throw new Error("missing memory tool");
    const call = (args: Record<string, unknown>): Promise<string> =>
      tool
        .execute("t1", args as unknown as MemoryArgs, undefined, undefined, ctx)
        .then((result) => textOf(result));

    // Fixed (qf-mcp-skills issue 14): the enum guards moved inside the try, so a caller that
    // bypasses the schema gets the model a hint to correct itself, not a tool error.
    expect(await call({ action: "add", scope: "global", text: "x" })).toBe(
      "scope 只能是 user 或 bot",
    );
    expect(await call({ action: "add", scope: "user", text: "x", kind: "todo" })).toBe(
      "kind 只能是 note 或 journal",
    );
    expect(new MemoriesRepo(db).list()).toHaveLength(0);
  });
});
