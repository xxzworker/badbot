import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate, migrations, readAppliedVersions, type Migration } from "./migrations.js";
import { closeQuietly } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];

function freshDb(): DatabaseSync {
  const db = openDb(":memory:");
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== undefined;
}

function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
    .all()
    .map((row) => row["name"])
    .filter((name): name is string => typeof name === "string");
}

function indexNames(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name ASC")
    .all()
    .map((row) => row["name"])
    .filter((name): name is string => typeof name === "string");
}

describe("migrate", () => {
  it("adds nullable room identities without changing existing messages", () => {
    const db = freshDb();
    migrate(db, migrations.filter((migration) => migration.version <= 26));
    db.exec(`INSERT INTO rooms (id, user_id, name, avatar, member_ids_json, admin_id, topic, created_at, updated_at)
      VALUES ('team', 'local', '协作', NULL, '["alice"]', 'alice', '', 1, 1)`);
    db.exec(`INSERT INTO room_messages (id, user_id, room_id, author_bot_id, role, text, attachments_json, created_at)
      VALUES ('old', 'local', 'team', '', 'user', '旧消息', NULL, 1)`);
    migrate(db);
    expect(db.prepare("SELECT id, text, client_id FROM room_messages").all()).toEqual([{ id: "old", text: "旧消息", client_id: null }]);
    migrate(db);
    expect(db.prepare("SELECT COUNT(*) AS count FROM room_messages").get()).toEqual({ count: 1 });
  });

  it("backfills calendar anchors without changing existing due times", () => {
    const db = freshDb();
    migrate(db, migrations.filter((migration) => migration.version <= 29));
    db.exec(`
      INSERT INTO timers (id, bot_id, due_at, note, created_at, status, attempts, repeat_ms, runs, days)
      VALUES ('weekday', 'main', 1000, 'check', 0, 'pending', 0, 86400000, 0, '1,2,3,4,5'),
             ('daily', 'main', 2000, 'check', 0, 'pending', 0, 86400000, 0, NULL),
             ('interval', 'main', 3000, 'check', 0, 'pending', 0, 60000, 0, NULL);
    `);
    migrate(db);
    expect(db.prepare("SELECT id, due_at, calendar_anchor_at FROM timers ORDER BY due_at").all()).toEqual([
      { id: "weekday", due_at: 1000, calendar_anchor_at: 1000 },
      { id: "daily", due_at: 2000, calendar_anchor_at: 2000 },
      { id: "interval", due_at: 3000, calendar_anchor_at: null },
    ]);
  });

  it("adds picture counts to existing usage rows", () => {
    const db = freshDb();
    migrate(db, migrations.filter((migration) => migration.version <= 30));
    db.prepare(
      `INSERT INTO usage
       (user_id, date, bot_id, model, turns, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("owner", "2026-11-01", "main", "model", 2, 10, 4, 1, 0, 0.01);
    migrate(db);
    expect(db.prepare("SELECT images FROM usage WHERE bot_id = ?").get("main")).toEqual({ images: 0 });
  });

  it("returns the current schema version", () => {
    const db = freshDb();
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
  });

  it("creates every business table", () => {
    const db = freshDb();
    migrate(db);
    expect(tableNames(db)).toEqual([
      "api_tokens",
      "approvals",
      "auth_sessions",
      "bots",
      "channel_inbound_receipts",
      "hosts",
      "inbox",
      "jobs",
      "memories",
      "message_reactions",
      "owner",
      "owner_cards",
      "requests",
      "room_cursors",
      "room_messages",
      "room_private_cursors",
      "room_runtime_state",
      "room_tool_calls",
      "rooms",
      "schema_migrations",
      "search_messages",
      "settings",
      "timers",
      "usage",
    ]);
  });

  it("records each migration in schema_migrations", () => {
    const db = freshDb();
    migrate(db);
    expect(db.prepare("SELECT version, name FROM schema_migrations").all()).toEqual([
      { version: 1, name: "initial_schema" },
      { version: 2, name: "owner_auth_settings_bots_usage" },
      { version: 3, name: "memories_and_search" },
      { version: 4, name: "bot_capabilities" },
      { version: 5, name: "rooms" },
      { version: 6, name: "search_messages_room_id" },
      { version: 7, name: "inbox" },
      { version: 8, name: "room_cursors" },
      { version: 9, name: "inbox_sending_status" },
      { version: 10, name: "remote_hosts_and_bot_machine" },
      { version: 11, name: "usage_cache_write_tokens" },
      { version: 12, name: "timer_days_and_paused" },
      { version: 13, name: "timer_last_fired_at" },
      { version: 14, name: "bot_context_budget" },
      { version: 15, name: "timer_last_error" },
      { version: 16, name: "room_private_cursors" },
      { version: 17, name: "default_model_opencode_go" },
      { version: 18, name: "room_runtime_state" },
      { version: 19, name: "timer_name_last_result" },
      { version: 20, name: "memory_kind_author" },
      { version: 21, name: "message_reactions" },
      { version: 22, name: "room_tool_calls" },
      { version: 23, name: "bot_thinking_level" },
      { version: 24, name: "room_runtime_speakers" },
      { version: 25, name: "job_delivered_at" },
      { version: 26, name: "owner_cards" },
      { version: 27, name: "room_message_client_identity" },
      { version: 28, name: "channel_inbound_receipts" },
      { version: 29, name: "conversation_reactions" },
      { version: 30, name: "timer_calendar_anchor" },
      { version: 31, name: "usage_images" },
      { version: 32, name: "memories_without_source_or_about_me" },
      { version: 33, name: "owner_totp" },
      { version: 34, name: "host_profile" },
      { version: 35, name: "host_via" },
    ]);
  });

  it("is idempotent", () => {
    const db = freshDb();
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({
      count: migrations.length,
    });
  });

  it("rejects a database with a migration newer than this build", () => {
    const db = freshDb();
    migrate(db);
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(999, "future_schema", 1);
    expect(() => migrate(db)).toThrow("数据库来自更新版本的 BadBot（迁移 999），当前版本只认识到 35。请升级 BadBot，或用升级前的备份恢复。");
  });

  it("preserves inbox rows while adding the sending status", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, -1));
    db.prepare(
      `INSERT INTO inbox
       (id, user_id, bot_id, kind, text, attachments_json, client_id, origin, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("before-v9", "owner", "main", "user", "hello", null, "client", "human", "queued", 1, 2);

    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(db.prepare("SELECT id, text, client_id, origin, status FROM inbox").all()).toEqual([
      { id: "before-v9", text: "hello", client_id: "client", origin: "human", status: "queued" },
    ]);
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'inbox'").get();
    expect(table?.["sql"]).toContain("'sending'");
  });

  it("adds a nullable context budget to bots and keeps existing rows", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, -1));
    db.prepare(
      "INSERT INTO bots (id, name, persona, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("b1", "Bot", "", 1, 1);
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(db.prepare("SELECT context_budget_tokens FROM bots WHERE id = ?").get("b1")).toEqual({
      context_budget_tokens: null,
    });
  });

  it("adds a nullable thinking level to bots and keeps existing rows", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 22));
    db.prepare(
      "INSERT INTO bots (id, name, persona, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("b1", "Bot", "", 1, 1);
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(db.prepare("SELECT thinking_level FROM bots WHERE id = ?").get("b1")).toEqual({
      thinking_level: null,
    });
  });

  it("adds last_error columns to timers and keeps existing rows", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 14));
    db.prepare(
      "INSERT INTO timers (id, bot_id, due_at, note, created_at, status) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("t1", "main", 5, "喝水", 1, "pending");
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(
      db.prepare("SELECT last_error, last_error_at FROM timers WHERE id = ?").get("t1"),
    ).toEqual({ last_error: null, last_error_at: null });
  });

  it("adds name and last_result to timers and keeps existing rows", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 18));
    db.prepare(
      "INSERT INTO timers (id, bot_id, due_at, note, created_at, status) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("t1", "main", 5, "喝水", 1, "pending");
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(
      db.prepare("SELECT name, last_result FROM timers WHERE id = ?").get("t1"),
    ).toEqual({ name: null, last_result: null });
  });

  it("adds memory kinds and authors while keeping old rows as notes", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 19));
    db.prepare(
      `INSERT INTO memories (id, scope, bot_id, text, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("old", "user", null, "[偏好] 旧笔记", "user_said", 1, 2);

    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(
      db.prepare("SELECT kind, author_bot_id FROM memories WHERE id = ?").get("old"),
    ).toEqual({ kind: "note", author_bot_id: null });
    expect(() =>
      db
        .prepare(
          `INSERT INTO memories (id, scope, bot_id, text, kind, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("bad", "user", null, "x", "diary", 3, 3),
    ).toThrow(/CHECK constraint failed/);
    expect(indexNames(db)).toContain("idx_memories_user_kind_created");
  });

  it("turns 关于我 into one shared note and drops memory sources", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 30));
    db.prepare(
      `INSERT INTO owner (user_id, password_hash, display_name, about_me, preferences_json, created_at)
       VALUES ('owner', '', '主人', '  叫我老陈，回答简短  ', '{}', 5)`,
    ).run();
    db.prepare(
      `INSERT INTO memories (id, scope, bot_id, text, source, created_at, updated_at)
       VALUES ('old', 'user', NULL, '[偏好] 喝茶', 'inferred', 1, 1)`,
    ).run();

    migrate(db);
    expect(db.prepare("SELECT scope, bot_id, text, kind, created_at FROM memories ORDER BY created_at").all()).toEqual([
      { scope: "user", bot_id: null, text: "[偏好] 喝茶", kind: "note", created_at: 1 },
      { scope: "user", bot_id: null, text: "叫我老陈，回答简短", kind: "note", created_at: 5 },
    ]);
    const columns = (table: string): unknown[] =>
      db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => row["name"]);
    expect(columns("memories")).not.toContain("source");
    expect(columns("owner")).not.toContain("about_me");
  });

  it("preserves rows when called again", () => {
    const db = freshDb();
    migrate(db);
    db.prepare(
      "INSERT INTO bots (id, name, persona, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("b1", "Bot", "", 1, 1);
    migrate(db);
    expect(db.prepare("SELECT id FROM bots").all()).toEqual([{ id: "b1" }]);
  });

  it("upgrades v1 bots rows into the BotConfigView columns", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 1));
    db.prepare(
      "INSERT INTO bots (id, name, config_json, created_at) VALUES (?, ?, ?, ?)",
    ).run("b1", "Bot", "{}", 1);
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(db.prepare("SELECT id, user_id, name, model, busy_mode FROM bots WHERE id = ?").get("b1")).toEqual({
      id: "b1",
      user_id: "owner",
      name: "Bot",
      // migration 17 moves a bot that never left the old default to opencode-go
      model: "opencode-go/deepseek-v4.1-flash",
      busy_mode: "steer",
    });
  });

  it("adds user_id with a local default to M1 business tables", () => {
    const db = freshDb();
    migrate(db);
    for (const table of ["timers", "jobs", "requests", "approvals"]) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all();
      const userId = rows.find((row) => row["name"] === "user_id");
      expect(userId, `${table} is missing user_id`).toBeDefined();
      expect(userId?.["notnull"]).toBe(1);
      expect(userId?.["dflt_value"]).toBe("'local'");
    }
  });

  it("defaults new M1.5 tables to the owner user id", () => {
    const db = freshDb();
    migrate(db);
    for (const table of ["bots", "auth_sessions", "api_tokens", "settings", "usage"]) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all();
      const userId = rows.find((row) => row["name"] === "user_id");
      expect(userId, `${table} is missing user_id`).toBeDefined();
      expect(userId?.["notnull"]).toBe(1);
      expect(userId?.["dflt_value"]).toBe("'owner'");
    }
    db.prepare(
      "INSERT INTO bots (id, name, persona, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("b1", "Bot", "", 1, 1);
    expect(db.prepare("SELECT user_id FROM bots WHERE id = ?").get("b1")).toEqual({
      user_id: "owner",
    });
  });

  it("creates the timer lookup indexes", () => {
    const db = freshDb();
    migrate(db);
    const names = indexNames(db);
    expect(names).toContain("idx_timers_status_due");
    expect(names).toContain("idx_timers_user_bot");
  });

  it("creates the jobs lookup indexes", () => {
    const db = freshDb();
    migrate(db);
    const names = indexNames(db);
    expect(names).toContain("idx_jobs_user_bot");
    expect(names).toContain("idx_jobs_user_status");
  });

  it("uses a composite primary key for requests", () => {
    const db = freshDb();
    migrate(db);
    const pk = db
      .prepare("PRAGMA table_info(requests)")
      .all()
      .filter((row) => Number(row["pk"]) > 0)
      .sort((left, right) => Number(left["pk"]) - Number(right["pk"]))
      .map((row) => row["name"]);
    expect(pk).toEqual(["user_id", "bot_id", "request_id"]);
  });

  it("enforces the allowed job statuses", () => {
    const db = freshDb();
    migrate(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO jobs (id, user_id, bot_id, kind, title, status, spec_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("j1", "local", "b1", "shell", "Title", "bogus", "{}"),
    ).toThrow();
  });

  it("enforces the allowed request states", () => {
    const db = freshDb();
    migrate(db);
    expect(() =>
      db
        .prepare(
          `INSERT INTO requests
             (user_id, bot_id, request_id, fingerprint, state, run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("local", "b1", "r1", "f", "bogus", "run", 1, 1),
    ).toThrow();
  });

  it("rolls back a failed first migration without recording it", () => {
    const db = freshDb();
    const list: Migration[] = [
      {
        version: 1,
        name: "bad",
        up(inner) {
          inner.exec("CREATE TABLE partial (id TEXT)");
          inner.exec("INSERT INTO missing_table VALUES (1)");
        },
      },
    ];

    expect(() => migrate(db, list)).toThrow();
    expect(readAppliedVersions(db)).toEqual([]);
    expect(tableExists(db, "partial")).toBe(false);
  });

  it("keeps earlier migrations when a later one fails", () => {
    const db = freshDb();
    const list: Migration[] = [
      {
        version: 1,
        name: "create",
        up(inner) {
          inner.exec("CREATE TABLE early (id TEXT)");
        },
      },
      {
        version: 2,
        name: "fail",
        up(inner) {
          inner.exec("CREATE TABLE partial (id TEXT)");
          inner.exec("INSERT INTO missing_table VALUES (1)");
        },
      },
    ];

    expect(() => migrate(db, list)).toThrow();
    expect(readAppliedVersions(db)).toEqual([1]);
    expect(tableExists(db, "early")).toBe(true);
    expect(tableExists(db, "partial")).toBe(false);
  });

  it("rejects migrations that are not in ascending order", () => {
    const db = freshDb();
    const list: Migration[] = [
      { version: 2, name: "second", up: () => undefined },
      { version: 1, name: "first", up: () => undefined },
    ];
    expect(() => migrate(db, list)).toThrow(/ascending/);
  });

  it("rejects duplicate versions", () => {
    const db = freshDb();
    const list: Migration[] = [
      { version: 1, name: "first", up: () => undefined },
      { version: 1, name: "again", up: () => undefined },
    ];
    expect(() => migrate(db, list)).toThrow(/duplicate migration version/);
  });

  it("rejects non-positive versions", () => {
    const db = freshDb();
    expect(() =>
      migrate(db, [{ version: 0, name: "zero", up: () => undefined }]),
    ).toThrow(/positive integer/);
  });

  it("refuses to apply a missing migration older than an applied one", () => {
    const db = freshDb();
    migrate(db, [
      { version: 1, name: "one", up: () => undefined },
      { version: 3, name: "three", up: () => undefined },
    ]);
    expect(() =>
      migrate(db, [
        { version: 1, name: "one", up: () => undefined },
        { version: 2, name: "two", up: () => undefined },
        { version: 3, name: "three", up: () => undefined },
      ]),
    ).toThrow(/missing but a newer migration/);
  });

  it("ships version 1 as the initial schema", () => {
    expect(migrations[0]?.version).toBe(1);
    expect(migrations[0]?.name).toBe("initial_schema");
  });

  it("ships version 2 as the owner/auth/settings/bots/usage schema", () => {
    expect(migrations[1]?.version).toBe(2);
    expect(migrations[1]?.name).toBe("owner_auth_settings_bots_usage");
  });

  it("ships version 3 as memories and search_messages", () => {
    expect(migrations[2]?.version).toBe(3);
    expect(migrations[2]?.name).toBe("memories_and_search");
  });

  it("creates rooms and room_messages with owner user_id default", () => {
    const db = freshDb();
    migrate(db);
    for (const table of ["rooms", "room_messages"]) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all();
      const userId = rows.find((row) => row["name"] === "user_id");
      expect(userId, `${table} is missing user_id`).toBeDefined();
      expect(userId?.["notnull"]).toBe(1);
      expect(userId?.["dflt_value"]).toBe("'owner'");
    }
    expect(indexNames(db)).toContain("idx_rooms_user");
    expect(indexNames(db)).toContain("idx_room_messages_room_created");
  });

  it("adds nullable room_id to search_messages and keeps existing rows", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 5));
    db.prepare(
      `INSERT INTO search_messages
         (user_id, bot_id, message_id, role, body, tokens, created_at, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("owner", "main", "m1", "user", "hello", "hello", 1, 0);
    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    const columns = db.prepare("PRAGMA table_info(search_messages)").all();
    expect(columns.some((row) => row["name"] === "room_id")).toBe(true);
    expect(indexNames(db)).toContain("idx_search_messages_room");
    expect(
      db.prepare("SELECT bot_id, message_id, room_id FROM search_messages WHERE message_id = ?").get("m1"),
    ).toEqual({ bot_id: "main", message_id: "m1", room_id: null });
  });

  it("adds days and paused to timers and keeps existing rows", () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, -1));
    db.prepare(
      "INSERT INTO timers (id, bot_id, due_at, note, created_at, status) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("t1", "main", 5, "喝水", 1, "pending");

    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    const columns = db
      .prepare("PRAGMA table_info(timers)")
      .all()
      .map((row) => row["name"]);
    expect(columns).toContain("days");
    expect(columns).toContain("paused");
    expect(db.prepare("SELECT due_at, note, days, paused FROM timers WHERE id = ?").get("t1")).toEqual({
      due_at: 5,
      note: "喝水",
      days: null,
      paused: 0,
    });
  });

  it("creates the inbox with its status check and delivery index", () => {
    const db = freshDb();
    migrate(db);
    const columns = db.prepare("PRAGMA table_info(inbox)").all();
    expect(columns.map((row) => row["name"])).toEqual([
      "id",
      "user_id",
      "bot_id",
      "kind",
      "text",
      "attachments_json",
      "client_id",
      "origin",
      "status",
      "created_at",
      "updated_at",
    ]);
    expect(indexNames(db)).toContain("idx_inbox_user_bot_status_created");
    expect(() =>
      db
        .prepare(
          "INSERT INTO inbox (id, bot_id, kind, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("i1", "main", "user", "hi", "dropped", 1, 1),
    ).toThrow(/CHECK constraint failed/);
  });

  it("adds room_tool_calls to an old database and keeps its room rows", () => {
    const db = freshDb();
    // A database written before the steps were stored: messages, no step table.
    migrate(db, migrations.slice(0, -1));
    db.prepare(
      "INSERT INTO rooms (id, name, member_ids_json, admin_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("team", "协作", JSON.stringify(["main", "bob"]), "main", 1, 1);
    db.prepare(
      "INSERT INTO room_messages (id, room_id, author_bot_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("m1", "team", "main", "assistant", "查完了", 2);

    expect(migrate(db)).toBe(migrations.at(-1)?.version);
    expect(db.prepare("SELECT id, text FROM room_messages WHERE id = ?").get("m1")).toEqual({
      id: "m1",
      text: "查完了",
    });
    expect(indexNames(db)).toContain("idx_room_tool_calls_message");
    const pk = db
      .prepare("PRAGMA table_info(room_tool_calls)")
      .all()
      .filter((row) => Number(row["pk"]) > 0)
      .sort((left, right) => Number(left["pk"]) - Number(right["pk"]))
      .map((row) => row["name"]);
    expect(pk).toEqual(["user_id", "room_id", "id"]);
  });

  it("creates room_cursors keyed by room and member", () => {
    const db = freshDb();
    migrate(db);
    const columns = db.prepare("PRAGMA table_info(room_cursors)").all();
    const pk = columns
      .filter((row) => Number(row["pk"]) > 0)
      .sort((left, right) => Number(left["pk"]) - Number(right["pk"]))
      .map((row) => row["name"]);
    expect(pk).toEqual(["user_id", "room_id", "bot_id"]);
    const userId = columns.find((row) => row["name"] === "user_id");
    expect(userId?.["notnull"]).toBe(1);
    expect(userId?.["dflt_value"]).toBe("'owner'");
  });

  it("creates memories and search_messages with owner user_id default", () => {
    const db = freshDb();
    migrate(db);
    for (const table of ["memories", "search_messages"]) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all();
      const userId = rows.find((row) => row["name"] === "user_id");
      expect(userId, `${table} is missing user_id`).toBeDefined();
      expect(userId?.["notnull"]).toBe(1);
      expect(userId?.["dflt_value"]).toBe("'owner'");
    }
  });
});

describe("migration 24 (room_runtime_speakers)", () => {
  // It drops the one-speaker columns, so a mistake here has no second chance: a database that went
  // through it is refused by every older build.
  it("carries a saved speaker, its read position and the rest of the room state into the list", () => {
    const db = freshDb();
    migrate(db, migrations.filter((migration) => migration.version <= 23));
    const insert = db.prepare(
      `INSERT INTO room_runtime_state (user_id, room_id, speaking_bot_id, queue_json, paused, relay_used, round,
         follow_ups_json, speak_after_created_at, speak_after_id) VALUES ('owner', ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
    );
    insert.run("speaking", "main", '["helper"]', 0, 2, 3, 1_700_000_000_000, "row-9");
    insert.run("no-anchor", "helper", "[]", 0, 1, 1, null, null);
    insert.run("quiet", null, "[]", 1, 6, 4, null, null);
    insert.run("blank", "", "[]", 0, 0, 1, null, null);

    expect(migrate(db)).toBe(migrations.at(-1)?.version);

    const rows = new Map(
      db
        .prepare("SELECT room_id, speakers_json, queue_json, paused, relay_used, round FROM room_runtime_state")
        .all()
        .map((row) => [row["room_id"], row]),
    );
    expect(JSON.parse(String(rows.get("speaking")?.["speakers_json"]))).toEqual([
      { botId: "main", speakAfter: { createdAt: 1_700_000_000_000, id: "row-9" } },
    ]);
    expect(rows.get("speaking")).toMatchObject({ queue_json: '["helper"]', paused: 0, relay_used: 2, round: 3 });
    expect(JSON.parse(String(rows.get("no-anchor")?.["speakers_json"]))).toEqual([{ botId: "helper" }]);
    expect(JSON.parse(String(rows.get("quiet")?.["speakers_json"]))).toEqual([]);
    expect(rows.get("quiet")).toMatchObject({ paused: 1, relay_used: 6 });
    expect(JSON.parse(String(rows.get("blank")?.["speakers_json"]))).toEqual([]);

    const columns = db
      .prepare("PRAGMA table_info(room_runtime_state)")
      .all()
      .map((row) => row["name"]);
    expect(columns).not.toContain("speaking_bot_id");
    expect(columns).not.toContain("speak_after_created_at");
    expect(columns).not.toContain("speak_after_id");
  });
});

describe("migration 25 (job_delivered_at)", () => {
  it("counts jobs that already ended as delivered and leaves running ones owed", () => {
    const db = freshDb();
    migrate(db, migrations.filter((migration) => migration.version <= 24));
    const insert = db.prepare(
      `INSERT INTO jobs (id, user_id, bot_id, kind, title, status, spec_json, started_at, ended_at)
       VALUES (?, 'local', 'main', 'shell', ?, ?, '{}', ?, ?)`,
    );
    insert.run("done", "done", "succeeded", 1, 5);
    insert.run("lost", "lost", "unknown", 2, null);
    insert.run("live", "live", "running", 3, null);

    expect(migrate(db)).toBe(migrations.at(-1)?.version);

    const rows = new Map(
      db.prepare("SELECT id, delivered_at FROM jobs").all().map((row) => [row["id"], row["delivered_at"]]),
    );
    expect(rows.get("done")).toBe(5);
    expect(rows.get("lost")).toBe(2);
    expect(rows.get("live")).toBeNull();
  });
});
