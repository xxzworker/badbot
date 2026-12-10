import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { backupDataDir, restoreDataDir } from "../../packages/server/dist/admin.js";

test("backup and restore round-trip preserves SQLite and selected data", () => {
  const root = mkdtempSync(join(tmpdir(), "pibot-admin-test-"));
  const source = join(root, "source");
  const restored = join(root, "restored");
  const archive = join(root, "backup.tgz");
  mkdirSync(join(source, "sessions"), { recursive: true });
  mkdirSync(join(source, "archive"), { recursive: true });
  mkdirSync(join(source, "media"), { recursive: true });
  const db = new DatabaseSync(join(source, "pibot.db"));
  db.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('round-trip');");
  writeFileSync(join(source, "sessions", "main.jsonl"), "session\n");
  writeFileSync(join(source, "archive", "old.jsonl"), "archive\n");
  writeFileSync(join(source, "media", "image.bin"), "media\n");
  writeFileSync(join(source, "secrets.json"), "{\"deepseek\":\"secret\"}\n");
  chmodSync(join(source, "secrets.json"), 0o600);

  try {
    backupDataDir(source, archive, db);
    db.close();
    restoreDataDir(restored, archive, false);

    const restoredDb = new DatabaseSync(join(restored, "pibot.db"));
    expect(restoredDb.prepare("SELECT value FROM sample").get()).toEqual({ value: "round-trip" });
    restoredDb.close();
    expect(readFileSync(join(restored, "sessions", "main.jsonl"), "utf8")).toBe("session\n");
    expect(readFileSync(join(restored, "archive", "old.jsonl"), "utf8")).toBe("archive\n");
    expect(readFileSync(join(restored, "media", "image.bin"), "utf8")).toBe("media\n");
    expect(statSync(join(restored, "secrets.json")).mode & 0o777).toBe(0o600);
  } finally {
    try {
      db.close();
    } catch {
      // The database is already closed after the successful round-trip.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore requires --force for a non-empty data directory", () => {
  const root = mkdtempSync(join(tmpdir(), "pibot-admin-force-test-"));
  const source = join(root, "source");
  const target = join(root, "target");
  const archive = join(root, "backup.tgz");
  mkdirSync(source, { recursive: true });
  const db = new DatabaseSync(join(source, "pibot.db"));
  db.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('new');");
  writeFileSync(join(source, "secrets.json"), "{}\n");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "old.txt"), "old\n");
  try {
    backupDataDir(source, archive, db);
    db.close();
    expect(() => restoreDataDir(target, archive, false)).toThrow("数据目录不为空");
    restoreDataDir(target, archive, true);
    // A restore replaces what a backup carries; anything else in the data dir stays.
    expect(readFileSync(join(target, "old.txt"), "utf8")).toBe("old\n");
  } finally {
    try {
      db.close();
    } catch {
      // The database is already closed after the successful backup.
    }
    rmSync(root, { recursive: true, force: true });
  }
});
