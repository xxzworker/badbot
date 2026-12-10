import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BACKUP_DIR_NAME, BACKUP_RETENTION, backupBeforeMigrations } from "./backup.js";
import { openDb } from "./db.js";
import { migrate, migrations } from "./migrations.js";

const dirs: string[] = [];
const dbs: DatabaseSync[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-backup-"));
  dirs.push(dir);
  return dir;
}

function open(path: string): DatabaseSync {
  const db = openDb(path);
  dbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of dbs.splice(0).reverse()) {
    if (db.isOpen) db.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function backupNames(dir: string): string[] {
  const path = join(dir, BACKUP_DIR_NAME);
  return existsSync(path) ? readdirSync(path).sort() : [];
}

describe("backupBeforeMigrations", () => {
  it("snapshots a non-empty database before pending migrations", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));
    migrate(db, migrations.slice(0, 2));
    db.prepare("INSERT INTO settings (user_id, key, value_json) VALUES (?, ?, ?)").run(
      "owner",
      "model_settings",
      '{"fallbackModel":null}',
    );

    const result = backupBeforeMigrations(db, { dataDir: dir, now: () => Date.UTC(2026, 9, 29, 12, 34, 56, 789) });

    expect(result.status).toBe("created");
    expect(result.fromVersion).toBe(2);
    expect(result.pending).toBe(migrations.length - 2);
    expect(result.path).toBe(
      join(dir, BACKUP_DIR_NAME, "pibot-pre-v2-20261029T123456789Z.db"),
    );
    expect(existsSync(result.path ?? "")).toBe(true);

    // The snapshot must carry the WAL-resident row and the old schema version.
    const copy = new DatabaseSync(result.path ?? "");
    try {
      expect(copy.prepare("SELECT key FROM settings").all()).toEqual([{ key: "model_settings" }]);
      expect(copy.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get()).toEqual({ n: 2 });
    } finally {
      copy.close();
    }
  });

  it("skips a fresh database with no schema", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));

    const result = backupBeforeMigrations(db, { dataDir: dir });

    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("empty");
    expect(backupNames(dir)).toEqual([]);
  });

  it("skips a database that has no migration pending", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));
    migrate(db);

    const result = backupBeforeMigrations(db, { dataDir: dir });

    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("up-to-date");
    expect(backupNames(dir)).toEqual([]);
  });

  it("keeps only the newest backups", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));
    migrate(db, migrations.slice(0, 2));
    const base = Date.UTC(2026, 9, 29, 12, 0, 0, 0);

    const results = [0, 1, 2, 3].map((step) =>
      backupBeforeMigrations(db, { dataDir: dir, now: () => base + step * 1000 }),
    );

    expect(results.map((result) => result.removed.length)).toEqual([0, 0, 0, 1]);
    const names = backupNames(dir);
    expect(names).toHaveLength(BACKUP_RETENTION);
    expect(names[0]).toBe("pibot-pre-v2-20261029T120001000Z.db");
    expect(results[3]?.removed).toEqual([join(dir, BACKUP_DIR_NAME, "pibot-pre-v2-20261029T120000000Z.db")]);
  });

  it("keeps the latest snapshot across schema version digit changes", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));
    const base = Date.UTC(2026, 9, 29, 12);
    migrate(db, migrations.slice(0, 9));
    const older = backupBeforeMigrations(db, { dataDir: dir, now: () => base, keep: 1 });
    migrate(db, migrations.slice(0, 10));
    const latest = backupBeforeMigrations(db, { dataDir: dir, now: () => base + 1000, keep: 1 });

    expect(existsSync(latest.path ?? "")).toBe(true);
    expect(existsSync(older.path ?? "")).toBe(false);
    expect(latest.removed).toEqual([older.path]);
  });

  it("aborts when the snapshot cannot be written", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));
    migrate(db, migrations.slice(0, 2));
    // A file where the backup directory belongs makes mkdirSync fail.
    writeFileSync(join(dir, BACKUP_DIR_NAME), "not a directory");

    expect(() => backupBeforeMigrations(db, { dataDir: dir })).toThrow(
      /pre-migration backup failed.*refusing to migrate/,
    );
  });

  it("keeps a custom retention count", () => {
    const dir = tempDir();
    const db = open(join(dir, "pibot.db"));
    migrate(db, migrations.slice(0, 2));
    const base = Date.UTC(2026, 9, 29, 12, 0, 0, 0);

    for (let step = 0; step < 3; step += 1) {
      backupBeforeMigrations(db, { dataDir: dir, now: () => base + step * 1000, keep: 1 });
    }

    expect(backupNames(dir)).toEqual(["pibot-pre-v2-20261029T120002000Z.db"]);
  });
});
