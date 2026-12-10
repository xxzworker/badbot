import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, JsonObject, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archiveDir, sessionFilePath, sessionsDir } from "../paths.js";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { SearchIndex } from "../store/search-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { applyMediaNote, applySteerPrefix, applyTimeStamp } from "../steer.js";
import { backfillSearchIndex, indexMessage, indexSessionFile } from "./indexer.js";

const BOT = "main";
const openDbs: DatabaseSync[] = [];
let dataDir = "";

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pibot-search-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
  await rm(dataDir, { recursive: true, force: true });
});

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return db;
}

function user(text: string, timestamp: number): UserMessage {
  return { role: "user", content: text, timestamp };
}

function assistant(text: string, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

function messageUserAssistant(text: string, timestamp: number): AssistantMessage {
  return {
    ...assistant("", timestamp),
    content: [
      {
        type: "toolCall",
        id: "say-index",
        name: "message_user",
        arguments: { text } satisfies JsonObject,
      },
    ],
    stopReason: "toolUse",
  };
}

function writeSession(messages: Parameters<SessionManager["appendMessage"]>[0][]): string {
  mkdirSync(sessionsDir(dataDir), { recursive: true });
  const file = sessionFilePath(dataDir, BOT);
  const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
  for (const message of messages) manager.appendMessage(message);
  return file;
}

describe("search indexer", () => {
  it("indexes a torn transcript without modifying the source file", () => {
    const db = freshDb();
    const file = writeSession([user("部署需要检查", 1_000), assistant("部署检查完成", 2_000)]);
    const torn = `${readFileSync(file, "utf8")}{"type":"message","id":"torn"`;
    writeFileSync(file, torn);

    expect(indexSessionFile(db, file, BOT, false)).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(torn);
    expect(new SearchIndex(db).search("部署检查完成")).toHaveLength(1);
  });

  it("leaves empty and version-2 transcripts unchanged while indexing", () => {
    const db = freshDb();
    mkdirSync(sessionsDir(dataDir), { recursive: true });
    const file = sessionFilePath(dataDir, BOT);
    writeFileSync(file, "");
    expect(indexSessionFile(db, file, BOT, false)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("");

    const legacy = [
      { type: "session", version: 2, id: "legacy", timestamp: "2024-01-01T00:00:00.000Z", cwd: dataDir },
      { type: "message", id: "old-message", parentId: null, timestamp: "2024-01-01T00:00:01.000Z", message: user("旧的部署记录", 1_000) },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    writeFileSync(file, legacy);
    expect(indexSessionFile(db, file, BOT, true)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(legacy);
    expect(new SearchIndex(db).search("部署记录")[0]?.archived).toBe(true);
  });

  it("keeps version-1 message identities stable across repeated indexing", () => {
    const db = freshDb();
    mkdirSync(sessionsDir(dataDir), { recursive: true });
    const file = sessionFilePath(dataDir, BOT);
    writeFileSync(file, [
      { type: "session", version: 1, id: "legacy", timestamp: "2024-01-01T00:00:00.000Z", cwd: dataDir },
      { type: "message", timestamp: "2024-01-01T00:00:01.000Z", message: user("旧的部署记录", 1_000) },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    indexSessionFile(db, file, BOT, true);
    const first = new SearchIndex(db).search("部署记录");
    indexSessionFile(db, file, BOT, true);
    expect(new SearchIndex(db).search("部署记录")).toEqual(first);
  });

  it("indexes a session file, skips tool-only emptiness, and is idempotent", () => {
    const db = freshDb();
    const file = writeSession([
      user("明天下午三点开会", 1_000),
      assistant("好，已记下", 2_000),
    ]);
    expect(indexSessionFile(db, file, BOT, false)).toBe(2);
    expect(indexSessionFile(db, file, BOT, false)).toBe(2);
    const index = new SearchIndex(db);
    expect(index.search("下午三点")).toHaveLength(1);
    expect(index.search("开会")[0]?.role).toBe("user");
    const count = db.prepare("SELECT COUNT(*) AS count FROM search_messages").get();
    expect(count).toEqual({ count: 2 });
  });

  it("indexes the owner's text without the steer marker, date stamp or media note", () => {
    const db = freshDb();
    const at = new Date(2026, 10, 4, 14, 5).getTime();
    // Exactly what the model sees for a steered message with a video attached.
    const envelope = applyMediaNote(applySteerPrefix(applyTimeStamp("服务器端口 8080 改了", at)), [
      { kind: "video", url: "/api/v1/media/clip.mp4" },
    ]);
    const file = writeSession([user(envelope, at)]);

    expect(indexSessionFile(db, file, BOT, false)).toBe(1);
    const index = new SearchIndex(db);
    expect(index.search("服务器端口 8080")[0]?.snippet).toBe("服务器端口 8080 改了");
    expect(index.search("插话")).toHaveLength(0);
    expect(index.search("2026-11-04")).toHaveLength(0);
    expect(index.search("clip.mp4")).toHaveLength(0);
  });

  it("does not index job notes or group prompts as private chat", () => {
    const db = freshDb();
    const at = new Date(2026, 10, 4, 14, 5).getTime();
    const file = writeSession([
      user("私下说", 1_000),
      assistant("收到", 2_000),
      user("[JOB:done] 构建 结束（成功，用时 1 分钟）", 3_000),
      assistant("构建好了", 4_000),
      user("[群聊消息 · 用户]\n大家好", 5_000),
      assistant("群里见", 6_000),
      user("[WAKEUP] 定时检查", 7_000),
      // a reminder delivered while the owner was typing still arrives behind the steer marker
      user(applySteerPrefix(applyTimeStamp("[JOB:done] 部署 结束", at)), 8_000),
      user("还在吗", 9_000),
      assistant("在", 10_000),
    ]);
    expect(indexSessionFile(db, file, BOT, false)).toBe(5);
    const index = new SearchIndex(db);
    expect(index.search("私下说")).toHaveLength(1);
    expect(index.search("用时")).toHaveLength(0);
    expect(index.search("大家好")).toHaveLength(0);
    expect(index.search("群里见")).toHaveLength(0);
    expect(index.search("定时检查")).toHaveLength(0);
    expect(index.search("部署")).toHaveLength(0);
    expect(index.search("还在吗")).toHaveLength(1);
    expect(index.search("构建好了")).toHaveLength(1);
  });

  it("keeps silent wakeup replies out of search and the sidebar preview", () => {
    const db = freshDb();
    const file = writeSession([
      user("检查部署", 1_000),
      assistant("部署正常", 2_000),
      user("[WAKEUP] 检查部署", 3_000),
      assistant("NO_REPLY", 4_000),
    ]);
    indexSessionFile(db, file, BOT, false);

    const index = new SearchIndex(db);
    expect(index.preview({ botId: BOT })).toEqual({ text: "部署正常", at: 2_000 });
    expect(index.search("NO_REPLY")).toEqual([]);
  });

  it("indexMessage writes incrementally", () => {
    const db = freshDb();
    indexMessage(db, {
      botId: BOT,
      messageId: "n1",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 5,
    });
    expect(new SearchIndex(db).search("开会")).toHaveLength(1);
  });

  it("indexes a tool-call-only message_user bubble for search_messages", () => {
    const db = freshDb();
    const file = writeSession([messageUserAssistant("阶段汇报：索引已经完成", 2_000)]);

    expect(indexSessionFile(db, file, BOT, false)).toBe(1);
    const hit = new SearchIndex(db).search("索引已经完成")[0];
    expect(hit).toMatchObject({
      messageId: "say:say-index",
      botId: BOT,
      role: "assistant",
    });
    expect(hit?.snippet).toContain("阶段汇报：索引已经完成");
  });

  it("backfill indexes sessions and archive files with the archived flag", () => {
    const db = freshDb();
    const file = writeSession([
      user("明天下午三点开会", 1_000),
      assistant("好", 2_000),
    ]);
    const arch = archiveDir(dataDir);
    mkdirSync(arch, { recursive: true });
    copyFileSync(file, join(arch, `${BOT}-99.jsonl`));
    const result = backfillSearchIndex(db, dataDir);
    expect(result.files).toBe(2);
    expect(result.messages).toBeGreaterThan(0);
    indexMessage(db, {
      botId: BOT,
      messageId: "live-1",
      role: "user",
      text: "明天下午三点开会",
      createdAt: 3_000,
    });
    const index = new SearchIndex(db);
    const hits = index.search("开会");
    expect(hits.some((hit) => hit.archived)).toBe(true);
    expect(hits.some((hit) => !hit.archived)).toBe(true);
  });

  it("backfill indexes room transcripts with roomId", () => {
    const db = freshDb();
    db.prepare(
      `INSERT INTO rooms (id, user_id, name, member_ids_json, admin_id, topic, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("team", "owner", "协作", '["alice","bob"]', "alice", "", 1, 1);
    db.prepare(
      `INSERT INTO room_messages (id, user_id, room_id, author_bot_id, role, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("rm1", "owner", "team", "", "user", "群聊说明天下午三点开会", 10);
    db.prepare(
      `INSERT INTO room_messages (id, user_id, room_id, author_bot_id, role, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("rm2", "owner", "team", "alice", "assistant", "好的，下午三点见", 11);
    const dest = join(archiveDir(dataDir), "rooms", "oldroom-99");
    mkdirSync(dest, { recursive: true });
    writeFileSync(
      join(dest, "transcript.json"),
      `${JSON.stringify([
        { id: "a1", botId: "", role: "user", text: "归档群里的下午三点", createdAt: 1 },
      ])}\n`,
    );
    const result = backfillSearchIndex(db, dataDir);
    expect(result.messages).toBeGreaterThanOrEqual(3);
    const index = new SearchIndex(db);
    const live = index.search("群聊说明天")[0];
    expect(live?.roomId).toBe("team");
    expect(live?.botId).toBe("");
    expect(live?.archived).toBe(false);
    const archived = index.search("归档群里")[0];
    expect(archived?.roomId).toBe("oldroom");
    expect(archived?.archived).toBe(true);
  });

  it("continues backfilling after an unreadable session file", () => {
    const db = freshDb();
    writeSession([user("可搜索的部署记录", 1_000), assistant("收到", 2_000)]);
    // A path shaped like a transcript that cannot be read as one.
    const broken = join(sessionsDir(dataDir), "aaa.jsonl");
    mkdirSync(broken);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(() => backfillSearchIndex(db, dataDir)).not.toThrow();
    expect(new SearchIndex(db).search("部署记录")).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken));
  });

  it("continues backfilling after a torn archived room transcript", () => {
    const db = freshDb();
    const root = join(archiveDir(dataDir), "rooms");
    const broken = join(root, "aaa-1", "transcript.json");
    mkdirSync(join(root, "aaa-1"), { recursive: true });
    writeFileSync(broken, '[{"id":');
    mkdirSync(join(root, "zzz-2"));
    writeFileSync(join(root, "zzz-2", "transcript.json"), JSON.stringify([
      { id: "saved", botId: "main", role: "assistant", text: "归档部署记录", createdAt: 1 },
    ]));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(() => backfillSearchIndex(db, dataDir)).not.toThrow();
    expect(new SearchIndex(db).search("部署记录")[0]).toMatchObject({ messageId: "saved", archived: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken));
  });
});
