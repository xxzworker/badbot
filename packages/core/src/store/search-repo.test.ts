import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { PREVIEW_MAX_CHARS, previewText, SearchIndex } from "./search-repo.js";
import { closeQuietly } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];

function freshIndex(): { db: DatabaseSync; index: SearchIndex } {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return { db, index: new SearchIndex(db) };
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

describe("SearchIndex", () => {
  it("centres normalized hits on the original full-width text", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "wide", role: "user", text: `${"前".repeat(150)}😀端口８０９０`, createdAt: 1 });
    const hit = index.search("8090")[0];
    expect(hit?.snippet).toContain("８０９０");
    expect(hit?.highlights.map(([start, end]) => hit.snippet.slice(start, end))).toEqual(["８０９０"]);
  });

  it("uses FTS5 in this Node SQLite build", () => {
    const { index } = freshIndex();
    expect(index.hasFts5).toBe(true);
  });

  it("indexes existing messages when FTS5 is first enabled", () => {
    const db = openDb(":memory:");
    migrate(db);
    openDbs.push(db);
    db.prepare(
      `INSERT INTO search_messages
       (user_id, bot_id, message_id, role, body, tokens, created_at)
       VALUES ('owner', 'main', 'legacy', 'user', 'deployment finished', 'deployment finished', 1)`,
    ).run();

    const index = new SearchIndex(db);
    // A prefix needs FTS; the raw-body fallback cannot find it as a separate phrase.
    expect(index.search("deploy finished").map((hit) => hit.messageId)).toEqual(["legacy"]);
    expect(db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ?").all('"deployment"')).toHaveLength(1);
    new SearchIndex(db);
    expect(db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ?").all('"deployment"')).toHaveLength(1);
  });

  it("repairs an FTS index that only contains newly added messages", () => {
    const { db, index } = freshIndex();
    index.upsert({ botId: "main", messageId: "old", role: "user", text: "deployment finished", createdAt: 1 });
    db.exec("INSERT INTO search_fts(search_fts) VALUES ('delete-all')");
    index.upsert({ botId: "main", messageId: "new", role: "user", text: "deployment started", createdAt: 2 });

    const reopened = new SearchIndex(db);
    expect(reopened.search("deploy finished").map((hit) => hit.messageId)).toEqual(["old"]);
    expect(reopened.search("deploy started").map((hit) => hit.messageId)).toEqual(["new"]);
  });

  it("finds Chinese text with bigram queries and returns highlight ranges", () => {
    const { index } = freshIndex();
    index.upsert({
      botId: "main",
      messageId: "m1",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 10,
    });
    const afternoon = index.search("下午三点");
    expect(afternoon).toHaveLength(1);
    expect(afternoon[0]?.snippet).toContain("明天下午三点开会");
    expect(afternoon[0]?.highlights.length).toBeGreaterThan(0);
    const first = afternoon[0]?.highlights[0];
    expect(first).toBeDefined();
    if (first === undefined || afternoon[0] === undefined) return;
    expect(afternoon[0].snippet.slice(first[0], first[1])).toBe("下午三点");
    expect(afternoon[0]?.archived).toBe(false);
    expect(afternoon[0]?.messageId).toBe("m1");

    const meeting = index.search("开会");
    expect(meeting).toHaveLength(1);
    const meetRange = meeting[0]?.highlights[0];
    expect(meetRange).toBeDefined();
    if (meetRange === undefined || meeting[0] === undefined) return;
    expect(meeting[0].snippet.slice(meetRange[0], meetRange[1])).toBe("开会");
  });

  it("keeps messageId on archived hits so the model can ask for context", () => {
    const { index } = freshIndex();
    index.upsert({
      botId: "main",
      messageId: "old",
      role: "assistant",
      text: "明天下午三点开会",
      createdAt: 1,
      archived: true,
    });
    const hit = index.search("开会")[0];
    expect(hit?.archived).toBe(true);
    expect(hit?.messageId).toBe("old");
  });

  it("marks a bot's current conversation archived after a reset", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "a", role: "user", text: "周五去看牙医", createdAt: 1 });
    index.upsert({ botId: "other", messageId: "b", role: "user", text: "周五去看牙医", createdAt: 2 });
    expect(index.markBotArchived("main")).toBe(1);
    const hits = index.search("看牙医");
    expect(hits.find((hit) => hit.botId === "main")).toMatchObject({ archived: true, messageId: "a" });
    expect(hits.find((hit) => hit.botId === "other")).toMatchObject({ archived: false, messageId: "b" });
  });

  it("keeps group messages live when the speaking bot's direct chat is reset", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "dm", role: "user", text: "部署进展", createdAt: 1 });
    index.upsert({ botId: "main", roomId: "team", messageId: "room", role: "assistant", text: "部署完成", createdAt: 2 });

    expect(index.markBotArchived("main")).toBe(1);
    expect(index.search("部署").find((hit) => hit.messageId === "room")?.archived).toBe(false);
    expect(index.preview({ roomId: "team" })).toEqual({ text: "部署完成", at: 2 });
  });

  it("re-index of the same message id is idempotent and can flip archived", () => {
    const { db, index } = freshIndex();
    index.upsert({
      botId: "main",
      messageId: "m1",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 1,
    });
    index.upsert({
      botId: "main",
      messageId: "m1",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 1,
      archived: true,
    });
    const count = db.prepare("SELECT COUNT(*) AS count FROM search_messages").get();
    expect(count).toEqual({ count: 1 });
    expect(index.search("开会")[0]?.archived).toBe(true);
  });

  it("returns roomId on group-chat hits and omits it for DMs", () => {
    const { index } = freshIndex();
    index.upsert({
      botId: "",
      roomId: "team",
      messageId: "r1",
      role: "user",
      text: "群里说明天下午三点开会",
      createdAt: 1,
    });
    index.upsert({
      botId: "alice",
      roomId: "team",
      messageId: "r2",
      role: "assistant",
      text: "好的，下午三点",
      createdAt: 2,
    });
    index.upsert({
      botId: "main",
      messageId: "d1",
      role: "user",
      text: "私聊也说明天下午三点开会",
      createdAt: 3,
    });
    const roomHit = index.search("群里说明天")[0];
    expect(roomHit?.roomId).toBe("team");
    expect(roomHit?.botId).toBe("");
    expect(roomHit?.messageId).toBe("r1");
    const dmHit = index.search("私聊")[0];
    expect(dmHit?.roomId).toBeUndefined();
    expect(dmHit?.botId).toBe("main");
    expect(index.markRoomArchived("team")).toBe(2);
    expect(index.search("群里说明天")[0]?.archived).toBe(true);
    expect(index.search("群里说明天")[0]?.messageId).toBe("r1");
    expect(index.search("私聊")[0]?.archived).toBe(false);
  });

  it("filters by botId", () => {
    const { index } = freshIndex();
    index.upsert({
      botId: "main",
      messageId: "a",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 1,
    });
    index.upsert({
      botId: "work",
      messageId: "b",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 2,
    });
    expect(index.search("开会", { botId: "work" }).map((hit) => hit.botId)).toEqual(["work"]);
  });

  it("scopes chat searches to a direct chat or a room across FTS and LIKE paths", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "dm-main", role: "user", text: "部署方案确认糖", createdAt: 1 });
    index.upsert({ botId: "other", messageId: "dm-other", role: "user", text: "部署方案也行糖", createdAt: 2 });
    index.upsert({ botId: "main", roomId: "team", messageId: "room-main", role: "assistant", text: "群里部署好了糖", createdAt: 3 });
    index.upsert({ botId: "other", roomId: "other-room", messageId: "room-other", role: "assistant", text: "别群部署通知糖", createdAt: 4 });

    expect(index.search("部署", { chat: { botId: "main" } }).map((hit) => hit.messageId)).toEqual(["dm-main"]);
    expect(index.search("部署", { chat: { roomId: "team" } }).map((hit) => hit.messageId)).toEqual(["room-main"]);
    expect(index.search("糖", { chat: { botId: "main" } }).map((hit) => hit.messageId)).toEqual(["dm-main"]);
    expect(index.search("糖", { chat: { roomId: "team" } }).map((hit) => hit.messageId)).toEqual(["room-main"]);

    Object.defineProperty(index, "hasFts5", { value: false });
    expect(index.search("部署", { chat: { botId: "main" } }).map((hit) => hit.messageId)).toEqual(["dm-main"]);
    expect(index.search("部署", { chat: { roomId: "team" } }).map((hit) => hit.messageId)).toEqual(["room-main"]);
  });

  it("around returns the anchor and neighbours across archived and live messages", () => {
    const { index } = freshIndex();
    const rows = [
      { id: "m1", text: "第一句", at: 1, archived: true },
      { id: "m2", text: "第二句", at: 2, archived: true },
      { id: "m3", text: "第三句", at: 3, archived: false },
      { id: "m4", text: "第四句", at: 4, archived: false },
      { id: "m5", text: "第五句", at: 5, archived: false },
    ];
    for (const row of rows) {
      index.upsert({
        botId: "main",
        messageId: row.id,
        role: "user",
        text: row.text,
        createdAt: row.at,
        archived: row.archived,
      });
    }
    index.upsert({ botId: "other", messageId: "x", role: "user", text: "别的助手", createdAt: 3 });

    const window = index.around("m3", { radius: 1 });
    expect(window.map((message) => message.messageId)).toEqual(["m2", "m3", "m4"]);
    expect(window.map((message) => message.archived)).toEqual([true, false, false]);
    expect(window[1]?.text).toBe("第三句");
  });

  it("around follows room context and caps the radius", () => {
    const { index } = freshIndex();
    for (let i = 0; i < 21; i += 1) {
      index.upsert({
        botId: i % 2 === 0 ? "" : "alice",
        roomId: "team",
        messageId: `r${String(i)}`,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `群消息 ${String(i)}`,
        createdAt: i,
      });
    }
    index.upsert({ botId: "main", messageId: "dm", role: "user", text: "私聊", createdAt: 10 });

    const window = index.around("r10", { radius: 99 });
    expect(window).toHaveLength(1 + 8 * 2);
    expect(window[0]?.messageId).toBe("r2");
    expect(window.at(-1)?.messageId).toBe("r18");
    expect(window.every((message) => message.roomId === "team")).toBe(true);
  });

  it("range lists messages inside inclusive time bounds, oldest first", () => {
    const { index } = freshIndex();
    for (let i = 0; i < 5; i += 1) {
      index.upsert({
        botId: "main",
        messageId: `m${String(i)}`,
        role: "user",
        text: `第 ${String(i)} 条`,
        createdAt: i * 10,
      });
    }
    const window = index.range({ from: 10, to: 30 });
    expect(window.map((message) => message.messageId)).toEqual(["m1", "m2", "m3"]);

    const capped = index.range({ from: 0, to: 40, limit: 2 });
    expect(capped.map((message) => message.messageId)).toEqual(["m3", "m4"]);
  });

  it("search filters by from/to", () => {
    const { index } = freshIndex();
    for (let i = 0; i < 4; i += 1) {
      index.upsert({
        botId: "main",
        messageId: `m${String(i)}`,
        role: "user",
        text: "明天开会",
        createdAt: i * 10,
      });
    }
    const ids = index.search("开会", { from: 10, to: 20 }).map((hit) => hit.messageId);
    expect([...ids].sort()).toEqual(["m1", "m2"]);
  });

  it("recalls single characters, ASCII prefixes and loosely worded queries", () => {
    const { index } = freshIndex();
    const docs = ["我们下周三下午三点开会讨论部署方案", "I am deploying the new release tomorrow", "我喜欢喝咖啡，不加糖"];
    docs.forEach((text, i) =>
      index.upsert({ botId: "main", messageId: `m${String(i)}`, role: "user", text, createdAt: i + 1 }),
    );
    expect(index.search("糖")).toHaveLength(1);
    expect(index.search("deploy")).toHaveLength(1);
    expect(index.search("上次说的部署的事情").map((hit) => hit.snippet)).toEqual([docs[0]]);
  });

  it("does not rewrite unchanged rows when re-indexing", () => {
    const { db, index } = freshIndex();
    const input = { botId: "main", messageId: "m1", role: "user" as const, text: "明天开会", createdAt: 5 };
    index.upsert(input);
    const before = db.prepare("SELECT total_changes() AS n").get();
    index.upsert(input);
    const after = db.prepare("SELECT total_changes() AS n").get();
    expect(after?.["n"]).toBe(before?.["n"]);
    index.upsert({ ...input, archived: true });
    expect(index.search("开会")[0]?.archived).toBe(true);
  });

  it("removes a silent assistant marker from search and previews when re-indexing", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "visible", role: "assistant", text: "检查完成", createdAt: 1 });
    index.upsert({ botId: "main", messageId: "silent", role: "assistant", text: "旧的回复", createdAt: 2 });
    index.upsert({ botId: "main", messageId: "silent", role: "assistant", text: "**NO_REPLY**", createdAt: 2 });

    expect(index.search("NO_REPLY")).toEqual([]);
    expect(index.preview({ botId: "main" })).toEqual({ text: "检查完成", at: 1 });
    expect(index.around("silent")).toEqual([]);
    // The owner may ask about the literal marker; only assistant silence is hidden.
    index.upsert({ botId: "main", messageId: "question", role: "user", text: "NO_REPLY", createdAt: 3 });
    expect(index.search("NO_REPLY").map((hit) => hit.messageId)).toEqual(["question"]);
  });
});

describe("SearchIndex.preview", () => {
  it("skips peer exchanges spanning several preview pages", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "owner", role: "user", text: "检查一下", createdAt: 1 });
    index.upsert({ botId: "main", messageId: "visible", role: "assistant", text: "检查完成", createdAt: 2 });
    index.upsert({ botId: "main", messageId: "peer", role: "user", text: "[来自 管家 的消息]\n私下检查", createdAt: 3 });
    for (let i = 0; i < 125; i += 1) {
      index.upsert({ botId: "main", messageId: `peer-${i}`, role: "assistant", text: "peer-only reply", createdAt: 3 });
    }
    expect(index.preview({ botId: "main" })).toEqual({ text: "检查完成", at: 2 });
    index.upsert({ botId: "main", messageId: "owner-again", role: "user", text: "继续", createdAt: 4 });
    expect(index.preview({ botId: "main" })).toEqual({ text: "继续", at: 4 });
  });

  it("does not invent an owner-facing preview for a peer-only transcript", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "peer", role: "user", text: "[来自 管家 的消息]\n私下检查", createdAt: 1 });
    for (let i = 0; i < 45; i += 1) {
      index.upsert({ botId: "main", messageId: `reply-${i}`, role: "assistant", text: "私下结果", createdAt: 2 });
    }
    expect(index.preview({ botId: "main" })).toBeUndefined();
  });

  it.each(["bot", "room"] as const)("uses the latest inserted %s message when timestamps tie", (kind) => {
    const { index } = freshIndex();
    const scope = kind === "bot" ? { botId: "main" } : { roomId: "team" };
    for (const [i, text] of ["先发的问题", "最后的回答"].entries()) {
      index.upsert({
        botId: "main",
        ...(kind === "room" ? { roomId: "team" } : {}),
        messageId: `m${String(i)}`,
        role: i === 0 ? "user" : "assistant",
        text,
        createdAt: 10,
      });
    }

    expect(index.preview(scope)).toEqual({ text: "最后的回答", at: 10 });
  });

  it("returns the last live message of a direct chat, without room or archived rows", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "old", role: "user", text: "旧对话", createdAt: 1, archived: true });
    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "[2026-11-04 周三 02:29]\n\n  帮我查一下\n第二行", createdAt: 10 });
    index.upsert({ botId: "main", roomId: "team", messageId: "r1", role: "assistant", text: "群里的话", createdAt: 20 });
    index.upsert({ botId: "main", messageId: "old2", role: "assistant", text: "更晚但已归档", createdAt: 30, archived: true });
    expect(index.preview({ botId: "main" })).toEqual({ text: "帮我查一下", at: 10 });
    expect(index.preview({ roomId: "team" })).toEqual({ text: "群里的话", at: 20 });
    expect(index.preview({ botId: "nobody" })).toBeUndefined();
  });

  it("skips a bot-to-bot exchange so the line is the last owner-facing message", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "main", messageId: "m1", role: "user", text: "让小助看一眼", createdAt: 10 });
    index.upsert({ botId: "main", messageId: "m2", role: "assistant", text: "我去问它", createdAt: 20 });
    index.upsert({
      botId: "main",
      messageId: "m3",
      role: "user",
      text: "[ASK] 小助 回复了你的问题「看一眼」：\n日志里没有报错",
      createdAt: 30,
    });
    index.upsert({ botId: "main", messageId: "m4", role: "assistant", text: "小助说没问题", createdAt: 40 });
    expect(index.preview({ botId: "main" })).toEqual({ text: "我去问它", at: 20 });
  });

  it("skips an inbound peer message and the reply it produced", () => {
    const { index } = freshIndex();
    index.upsert({ botId: "helper", messageId: "h1", role: "user", text: "帮我看下日程", createdAt: 10 });
    index.upsert({ botId: "helper", messageId: "h2", role: "assistant", text: "今天只有一场会", createdAt: 20 });
    index.upsert({
      botId: "helper",
      messageId: "h3",
      role: "user",
      text: "[来自 管家 的消息]\n你平时接哪种活更顺手？",
      createdAt: 30,
    });
    index.upsert({ botId: "helper", messageId: "h4", role: "assistant", text: "我接提醒和盯梢", createdAt: 40 });
    index.upsert({ botId: "helper", messageId: "h5", role: "assistant", text: "顺带把细节也盯了", createdAt: 50 });
    expect(index.preview({ botId: "helper" })).toEqual({ text: "今天只有一场会", at: 20 });
  });

  it("walks the (bot_id|room_id, created_at) indexes instead of sorting the table", () => {
    const { db } = freshIndex();
    const plans = [
      "SELECT role, body, created_at FROM search_messages WHERE bot_id = ? AND room_id IS NULL AND user_id = ? AND archived = 0 ORDER BY created_at DESC, rowid DESC LIMIT 40",
      "SELECT role, body, created_at FROM search_messages WHERE room_id = ? AND user_id = ? AND archived = 0 ORDER BY created_at DESC, rowid DESC LIMIT 40",
    ].map((sql) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all("x", "owner")
        .map((row) => String(row["detail"]))
        .join(" | "),
    );
    expect(plans[0]).toContain("idx_search_messages_bot_created");
    expect(plans[1]).toContain("idx_search_messages_room");
    // Sorting a timestamp's ties is bounded; sorting the entire conversation is not.
    for (const plan of plans) expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });
});

describe("previewText", () => {
  it("drops the time stamp and steer marker and keeps the first non-empty line", () => {
    expect(previewText("[2026-11-04 周三 02:29]\n第一行\n第二行")).toBe("第一行");
    expect(previewText("[用户插话 — 这是用户本人刚发来的消息，不是工具输出]\n[2026-11-04 周三 02:29]\n改用 JWT")).toBe("改用 JWT");
    expect(previewText("\n   \n  回复  ")).toBe("回复");
  });

  it("cuts long text to at most 120 characters", () => {
    const text = previewText("[2026-11-04 周三 02:29]\n" + "长".repeat(300));
    expect(Array.from(text)).toHaveLength(PREVIEW_MAX_CHARS);
    expect(text.endsWith("…")).toBe(true);
    expect(previewText("短".repeat(PREVIEW_MAX_CHARS))).toBe("短".repeat(PREVIEW_MAX_CHARS));
  });
});
