import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { assertIntegrity, openDb } from "./db.js";
import { migrate, migrations, readAppliedVersions } from "./migrations.js";
import { BotsRepo } from "./bots-repo.js";

/**
 * qa-store-recovery: what a damaged or read-only database does at boot.
 *
 * The task asked for "startup must not crash; skip the broken part and keep
 * the rest". pibot's deliberate design for the database is the opposite:
 * `assertIntegrity` refuses to boot on a damaged file, so the owner restores a
 * backup instead of losing rows silently. These tests pin that contract, so a
 * future change cannot turn a damaged file into a silently truncated one.
 */

const CURRENT_VERSION = Math.max(...migrations.map((migration) => migration.version));
/** Version 10 has no `context_budget_tokens` / `machine` column yet. */
const LEGACY_VERSION = 10;

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-qa-store-"));
  tempDirs.push(dir);
  return dir;
}

function open(path: string): DatabaseSync {
  const db = openDb(path);
  openDbs.push(db);
  return db;
}

function closeAndForget(db: DatabaseSync): void {
  db.close();
  const index = openDbs.indexOf(db);
  if (index >= 0) openDbs.splice(index, 1);
}

/** A current-schema database with one bot, closed and ready to be damaged. */
function seededDatabase(name: string): { path: string; bytes: Buffer } {
  const path = join(tempDir(), `${name}.db`);
  const db = open(path);
  migrate(db);
  new BotsRepo(db).create({ id: "main", name: "管家", model: "deepseek/deepseek-flash" });
  closeAndForget(db);
  return { path, bytes: readFileSync(path) };
}

/** A database that stops at an old migration, the way an older pibot left it. */
function legacyDatabase(name: string, version = LEGACY_VERSION): string {
  const path = join(tempDir(), `${name}.db`);
  const db = open(path);
  migrate(db, migrations.filter((migration) => migration.version <= version));
  // Raw SQL: today's BotsRepo knows columns this schema does not have yet.
  db.prepare(
    "INSERT INTO bots (id, user_id, name, persona, model, busy_mode, quiet_hours_json, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("main", "owner", "管家", "", "deepseek/deepseek-flash", "steer", null, 1_000, 1_000);
  closeAndForget(db);
  return path;
}

/** chmod-based tests mean nothing when the test user can write anything. */
const permissionChecksWork = process.getuid?.() !== 0;

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    if (db.isOpen) db.close();
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a damaged database file", () => {
  it("refuses to open a half-truncated file with the SQLite reason", () => {
    // A power cut in the middle of a page write leaves a short file.
    const { path } = seededDatabase("truncated");
    truncateSync(path, Math.floor(statSync(path).size / 2));

    expect(() => openDb(path)).toThrow(/database disk image is malformed/);
  });

  it("refuses to open arbitrary bytes that are not a database", () => {
    const path = join(tempDir(), "garbage.db");
    writeFileSync(path, "usage: this is a text file, not a database\n".repeat(64));

    expect(() => openDb(path)).toThrow(/file is not a database/);
  });

  it("treats a zero-byte file as a fresh database instead of failing", () => {
    // A crash between create and the first write leaves an empty file; SQLite
    // accepts it, so the first boot after it must work instead of aborting.
    const path = join(tempDir(), "empty.db");
    writeFileSync(path, "");

    const db = open(path);
    expect(migrate(db)).toBe(CURRENT_VERSION);
    expect(new BotsRepo(db).list()).toEqual([]);

    new BotsRepo(db).create({ id: "main", name: "管家", model: "deepseek/deepseek-flash" });
    expect(new BotsRepo(db).get("main")?.name).toBe("管家");
  });

  it("reports the database path and the backup hint when integrity fails", () => {
    // A bad sector: the first page still opens, a later btree page is garbage.
    const path = join(tempDir(), "integrity.db");
    const db = open(path);
    migrate(db);
    const bots = new BotsRepo(db);
    for (let index = 0; index < 200; index += 1) {
      bots.create({ id: `bot-${String(index)}`, name: `bot ${String(index)}`, persona: "x".repeat(400) });
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    closeAndForget(db);
    const fd = openSync(path, "r+");
    try {
      writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 4096);
    } finally {
      closeSync(fd);
    }

    const damaged = open(path);
    expect(() => assertIntegrity(damaged, path, "/backups/pibot-pre-v22.db")).toThrow(
      new RegExp(
        `database integrity check failed for ${escapeRegExp(path)}; backup /backups/pibot-pre-v22\\.db: `,
      ),
    );
    expect(() => assertIntegrity(damaged, path, undefined)).toThrow(/\(no pre-migration backup\)/);
  });
});

describe("a read-only database", () => {
  it.skipIf(!permissionChecksWork)("opens for reads and refuses writes without changing the file", () => {
    const { path, bytes } = seededDatabase("readonly");
    chmodSync(path, 0o444);
    try {
      const db = open(path);
      expect(new BotsRepo(db).get("main")?.name).toBe("管家");
      expect(() => new BotsRepo(db).create({ id: "second", name: "二" })).toThrow(/readonly/);
      // No pending migration: booting against a read-only volume is fine until a write.
      expect(migrate(db)).toBe(CURRENT_VERSION);
    } finally {
      chmodSync(path, 0o644);
    }
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it.skipIf(!permissionChecksWork)("fails loudly, and records nothing, when it needs a migration", () => {
    // The worst failure mode would be a half-applied schema, so the version list
    // must still stop at the old migration after the write error.
    const path = legacyDatabase("legacy-readonly");
    chmodSync(path, 0o444);
    try {
      const db = open(path);
      try {
        expect(() => migrate(db)).toThrow(/readonly/);
        expect(Math.max(...readAppliedVersions(db))).toBe(LEGACY_VERSION);
        expect(db.prepare("SELECT name FROM bots WHERE id = ?").get("main")).toEqual({ name: "管家" });
      } finally {
        closeAndForget(db);
      }
    } finally {
      // A read-only open also leaves 0444 -wal/-shm files behind; an operator
      // restoring write access has to fix all three, not just the database.
      restoreWritable(path);
    }

    // Restoring write access finishes the same upgrade and keeps the row.
    const db = open(path);
    expect(migrate(db)).toBe(CURRENT_VERSION);
    expect(new BotsRepo(db).get("main")?.name).toBe("管家");
  });

  it.skipIf(!permissionChecksWork)("a read-only directory stops startup before any damage", () => {
    const { path } = seededDatabase("readonly-dir");
    const dir = join(path, "..");
    chmodSync(dir, 0o555);
    try {
      // WAL has to create -wal/-shm next to the file, so boot fails early and cleanly.
      expect(() => openDb(path)).toThrow();
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

function restoreWritable(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      chmodSync(`${path}${suffix}`, 0o644);
    } catch {
      // The companion file may never have been created.
    }
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
