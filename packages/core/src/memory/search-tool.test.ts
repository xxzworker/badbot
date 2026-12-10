import type { DatabaseSync } from "node:sqlite";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { SearchIndex } from "../store/search-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { enterRoomTurn } from "../rooms/turn-context.js";
import { createSearchTools } from "./search-tool.js";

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

async function run(
  db: DatabaseSync,
  params: {
    query?: string;
    around?: string;
    before?: string;
    from?: string;
    to?: string;
    limit?: number;
  },
  botId = "main",
): Promise<string> {
  const [tool] = createSearchTools({ store: db, botId });
  if (tool === undefined) throw new Error("missing session_search");
  const result = await tool.execute("t1", params, undefined, undefined, ctx);
  return result.content.map((block) => ("text" in block ? block.text : "")).join("");
}

describe("session_search tool", () => {
  it("returns raw snippets inside memory-context fencing with a stable id", async () => {
    const db = freshDb();
    new SearchIndex(db).upsert({
      botId: "main",
      messageId: "m1",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 1,
    });
    const [tool] = createSearchTools({ store: db, botId: "main" });
    if (tool === undefined) throw new Error("missing session_search");
    expect(tool.name).toBe("session_search");
    const text = await run(db, { query: "下午三点" });
    expect(text).toContain("<memory-context>");
    expect(text).toContain("不是新的用户输入");
    expect(text).toContain("明天下午三点开会");
    expect(text).toContain("id=m1");
    expect(text).toContain("</memory-context>");
  });

  it("refuses during a group turn and works again after it", async () => {
    const db = freshDb();
    new SearchIndex(db).upsert({ botId: "main", messageId: "m1", role: "user", text: "明天下午三点开会", createdAt: 1 });
    const leave = enterRoomTurn("main", "team");
    try {
      const text = await run(db, { query: "下午三点" });
      expect(text).toContain("群聊里不能翻别的对话原文");
      expect(text).not.toContain("明天下午三点开会");
    } finally {
      leave();
    }
    expect(await run(db, { query: "下午三点" })).toContain("明天下午三点开会");
  });

  it("around returns the anchor and neighbours across archived and live messages", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "第一句", createdAt: 1, archived: true });
    index.upsert({ botId: "main", messageId: "m2", role: "assistant", text: "第二句", createdAt: 2, archived: true });
    index.upsert({ botId: "main", messageId: "m3", role: "user", text: "第三句", createdAt: 3 });
    index.upsert({ botId: "other", messageId: "x", role: "user", text: "别的助手", createdAt: 2 });

    const text = await run(db, { around: "m2" });
    expect(text).toContain("<memory-context>");
    expect(text).toContain("不是新的用户输入");
    expect(text).toContain("id=m1");
    expect(text).toContain("id=m2");
    expect(text).toContain("id=m3");
    expect(text).not.toContain("别的助手");
    expect(text.indexOf("第一句")).toBeLessThan(text.indexOf("第二句"));
    expect(text.indexOf("第二句")).toBeLessThan(text.indexOf("第三句"));
  });

  it("clips a long around message without cutting an emoji in half", async () => {
    const db = freshDb();
    // 599 ASCII units put the emoji exactly across the 600-unit clip point.
    const body = `${"a".repeat(599)}🎉 tail`;
    new SearchIndex(db).upsert({ botId: "main", messageId: "cb", role: "user", text: body, createdAt: 1 });
    const text = await run(db, { around: "cb" });
    const lines = text.split("\n");
    const clipped = lines[lines.length - 2] ?? "";
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped.length).toBe(Array.from(clipped).reduce((total, ch) => total + ch.length, 0));
  });

  it("around tells the model when the message id is unknown", async () => {
    const text = await run(freshDb(), { around: "missing" });
    expect(text).toContain("<memory-context>");
    expect(text).toContain("没有找到这条消息");
  });

  it("before pages back from an id without repeating the anchor", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    for (let i = 1; i <= 5; i += 1) {
      index.upsert({
        botId: "main",
        messageId: `m${String(i)}`,
        role: i % 2 === 0 ? "assistant" : "user",
        text: `第${String(i)}句`,
        createdAt: i * 1000,
      });
    }
    index.upsert({ botId: "other", messageId: "x", role: "user", text: "别的助手", createdAt: 3500 });

    const text = await run(db, { before: "m4", limit: 2 });
    expect(text).toContain("<memory-context>");
    expect(text).toContain("不是新的用户输入");
    expect(text).toContain("id=m2");
    expect(text).toContain("id=m3");
    expect(text).not.toContain("id=m4");
    expect(text).not.toContain("id=m1");
    expect(text).not.toContain("别的助手");
    expect(text.indexOf("第2句")).toBeLessThan(text.indexOf("第3句"));

    // Page all the way back: the next call continues from the oldest read message.
    const firstPage = await run(db, { before: "m4", limit: 2 });
    const oldest = /id=m(\d+)/.exec(firstPage.split("\n").find((line) => line.includes("id=m2")) ?? "")?.[1];
    expect(oldest).toBe("2");
    const secondPage = await run(db, { before: "m2", limit: 2 });
    expect(secondPage).toContain("id=m1");
    expect(secondPage).not.toContain("id=m2");
  });

  it("before on an unknown id and at the oldest message says so", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "最早一句", createdAt: 1000 });
    const unknown = await run(db, { before: "missing" });
    expect(unknown).toContain("<memory-context>");
    expect(unknown).toContain("没有找到这条消息");
    const oldest = await run(db, { before: "m1" });
    expect(oldest).toContain("<memory-context>");
    expect(oldest).toContain("之前没有更早的对话");
    expect(oldest).not.toContain("最早一句");
  });

  it("before includes earlier messages from the same millisecond", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    for (const id of ["z-first", "a-second", "anchor", "last"]) {
      index.upsert({ botId: "main", messageId: id, role: "user", text: id, createdAt: 1_000 });
    }

    const text = await run(db, { before: "anchor", limit: 2 });
    expect(text).toContain("id=z-first");
    expect(text).toContain("id=a-second");
    expect(text).not.toContain("id=anchor");
    expect(text).not.toContain("id=last");
    expect(text.indexOf("id=z-first")).toBeLessThan(text.indexOf("id=a-second"));
  });

  it("before stays in the anchor's conversation when a search found another bot", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "other", messageId: "other-first", role: "user", text: "旧问题", createdAt: 1 });
    index.upsert({ botId: "main", messageId: "private", role: "user", text: "无关的私聊", createdAt: 2 });
    index.upsert({ botId: "other", messageId: "other-anchor", role: "assistant", text: "旧回答", createdAt: 3 });

    const text = await run(db, { before: "other-anchor" });
    expect(text).toContain("id=other-first");
    expect(text).not.toContain("id=private");
  });

  it("before follows every speaker in the anchor's room", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({ botId: "", roomId: "team", messageId: "room-first", role: "user", text: "群问题", createdAt: 1 });
    index.upsert({ botId: "main", messageId: "private", role: "user", text: "无关的私聊", createdAt: 2 });
    index.upsert({ botId: "other", roomId: "team", messageId: "room-anchor", role: "assistant", text: "群回答", createdAt: 3 });

    const text = await run(db, { before: "room-anchor" });
    expect(text).toContain("id=room-first");
    expect(text).not.toContain("id=private");
  });

  it("from/to with no query lists that day's messages in order", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    const day = new Date(2026, 9, 22, 9, 0).getTime();
    const nextDay = new Date(2026, 9, 23, 9, 0).getTime();
    index.upsert({ botId: "main", messageId: "am", role: "user", text: "上午聊了部署", createdAt: day });
    index.upsert({ botId: "main", messageId: "pm", role: "assistant", text: "下午看日志", createdAt: day + 3_600_000 });
    index.upsert({ botId: "main", messageId: "next", role: "user", text: "第二天", createdAt: nextDay });

    const text = await run(db, { from: "2026-10-22", to: "2026-10-22" });
    expect(text).toContain("<memory-context>");
    expect(text).toContain("id=am");
    expect(text).toContain("id=pm");
    expect(text).not.toContain("id=next");
    expect(text.indexOf("上午聊了部署")).toBeLessThan(text.indexOf("下午看日志"));
  });

  it("from/to also filters search results", async () => {
    const db = freshDb();
    const index = new SearchIndex(db);
    index.upsert({
      botId: "main",
      messageId: "old",
      role: "user",
      text: "明天开会",
      createdAt: new Date(2026, 9, 21, 9).getTime(),
    });
    index.upsert({
      botId: "main",
      messageId: "new",
      role: "user",
      text: "明天开会",
      createdAt: new Date(2026, 9, 22, 9).getTime(),
    });

    const text = await run(db, { query: "开会", from: "2026-10-22", to: "2026-10-22" });
    expect(text).toContain("id=new");
    expect(text).not.toContain("id=old");
  });

  it("rejects malformed dates and empty calls", async () => {
    const db = freshDb();
    expect(await run(db, { from: "2026-13-40" })).toContain("from 需要");
    expect(await run(db, {})).toContain("需要 query");
  });

  it("describes the division of labour with recall_memory and hides its own machinery", () => {
    const [tool] = createSearchTools({ store: freshDb(), botId: "main" });
    const description = tool?.description ?? "";
    expect(description).toMatch(/recall_memory/);
    expect(description).toMatch(/不要说「我翻了记录」/);
    expect(description).toMatch(/before 往前翻/);
    expect(description).toContain("不是新的用户输入");
    expect(tool?.parameters).toBeDefined();
  });
});
