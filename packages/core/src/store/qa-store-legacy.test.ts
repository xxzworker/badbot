import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CAPABILITIES } from "@pibot/protocol";
import { openDb } from "./db.js";
import { migrate, migrations } from "./migrations.js";
import { BotsRepo } from "./bots-repo.js";
import { InboxRepo } from "./inbox-repo.js";
import { MemoriesRepo } from "./memories-repo.js";

/**
 * qa-store-recovery: a data directory written by an older pibot must still be
 * readable after the upgrade. `migrations.test.ts` checks each migration on its
 * own; these tests read old rows through today's repos, which is what boot does.
 */

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-qa-legacy-"));
  tempDirs.push(dir);
  return dir;
}

function open(path: string): DatabaseSync {
  const db = openDb(path);
  openDbs.push(db);
  return db;
}

function migrateTo(db: DatabaseSync, version: number): number {
  return migrate(db, migrations.filter((migration) => migration.version <= version));
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    if (db.isOpen) db.close();
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("an old pibot data directory", () => {
  it("reads version-10 rows through today's repos after the upgrade", () => {
    const path = join(tempDir(), "v10.db");
    const db = open(path);
    expect(migrateTo(db, 10)).toBe(10);

    // Rows the way the old build wrote them: a bot, a queued inbox message,
    // a note memory, and an owner preference.
    db.prepare(
      "INSERT INTO bots (id, user_id, name, persona, model, busy_mode, quiet_hours_json, capabilities_json, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("main", "owner", "管家", "老性格", "deepseek/deepseek-flash", "queue", null, null, 1_000, 1_000);
    db.prepare(
      "INSERT INTO inbox (id, user_id, bot_id, kind, text, attachments_json, client_id, origin, status, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("row-1", "owner", "main", "user", "崩之前发的一句", null, null, null, "queued", 2_000, 2_000);
    db.prepare(
      "INSERT INTO memories (id, user_id, scope, bot_id, text, source, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("mem-1", "owner", "user", null, "主人喜欢简短的回答", "user_said", 3_000, 3_000);
    db.prepare(
      "INSERT INTO settings (user_id, key, value_json) VALUES (?, ?, ?)",
    ).run("owner", "timezone", JSON.stringify("Asia/Shanghai"));

    expect(migrate(db)).toBe(Math.max(...migrations.map((migration) => migration.version)));

    const bots = new BotsRepo(db);
    expect(bots.get("main")).toMatchObject({
      id: "main",
      name: "管家",
      persona: "老性格",
      busyMode: "queue",
      contextBudgetTokens: null,
    });

    const inbox = new InboxRepo(db);
    expect(inbox.listQueued("main").map((row) => [row.text, row.status])).toEqual([["崩之前发的一句", "queued"]]);
    // The status added by a later migration works on the upgraded table.
    expect(inbox.setStatus("row-1", "sending")).toBe(true);
    expect(inbox.listByStatus("main", "sending").map((row) => row.id)).toEqual(["row-1"]);

    const memories = new MemoriesRepo(db);
    expect(memories.list().map((memory) => [memory.text, memory.kind])).toEqual([
      ["主人喜欢简短的回答", "note"],
    ]);

    expect(db.prepare("SELECT value_json FROM settings WHERE key = ?").get("timezone")).toEqual({
      value_json: JSON.stringify("Asia/Shanghai"),
    });
  });

  it("keeps a version-1 bot's name and moves its untouched model to the current default", () => {
    const path = join(tempDir(), "v1.db");
    const db = open(path);
    expect(migrateTo(db, 1)).toBe(1);
    // M1 wrote the name and a JSON blob; the blob was never read back.
    db.prepare("INSERT INTO bots (id, name, config_json, created_at) VALUES (?, ?, ?, ?)").run(
      "main",
      "管家",
      JSON.stringify({ model: "deepseek-flash" }),
      1_000,
    );

    expect(migrate(db)).toBe(Math.max(...migrations.map((migration) => migration.version)));

    const bot = new BotsRepo(db).get("main");
    expect(bot?.name).toBe("管家");
    // Migration 17 renames the abandoned M1 default; a bot on any other model is untouched.
    expect(bot?.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(bot?.busyMode).toBe("steer");
    expect(bot?.capabilities).toEqual(DEFAULT_CAPABILITIES);
  });
});
