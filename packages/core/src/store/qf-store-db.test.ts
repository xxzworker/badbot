import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";

/**
 * qf-store: a database file shorter than one SQLite page.
 *
 * SQLite reads a file it cannot fit a page into as an *empty* database, so a
 * half-written file was silently replaced by a fresh schema on the next boot
 * (qa-store-recovery report, problem 5). `openDb` now refuses it by name.
 */

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-qf-store-db-"));
  tempDirs.push(dir);
  return dir;
}

/** A current-schema database, closed, ready to be damaged. */
function seededDatabase(name: string): string {
  const path = join(tempDir(), `${name}.db`);
  const db = openDb(path);
  migrate(db);
  db.close();
  return path;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    if (db.isOpen) db.close();
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a database file shorter than one page", () => {
  it("refuses a real database truncated below one page instead of starting empty", () => {
    // The report's reproduction: SIGKILL, then only part of the header page survives.
    // With the page count only in the (lost) WAL, SQLite boots this as a brand new
    // database. 2048 bytes is also below the default 4096-byte page.
    const path = seededDatabase("half-page");
    truncateSync(path, 2048);
    const before = readFileSync(path);

    expect(() => openDb(path)).toThrow(/不是一个能打开的 SQLite 数据库/);
    expect(() => openDb(path)).toThrow(/请从备份恢复/);
    // Left exactly as it was: no fresh schema written over the old one.
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it("refuses a tiny file that cannot even hold a header", () => {
    // SQLite opens a 1-byte file as an empty database rather than rejecting it.
    for (const size of [1, 40]) {
      const path = join(tempDir(), `tiny-${String(size)}.db`);
      writeFileSync(path, Buffer.alloc(size, 0x41));
      const before = readFileSync(path);

      expect(() => openDb(path)).toThrow(/不是一个能打开的 SQLite 数据库/);
      expect(readFileSync(path).equals(before)).toBe(true);
    }
  });

  it("leaves a file without a SQLite header to SQLite's own wording", () => {
    // "file is not a database" is a different failure (and never a fresh database),
    // so the size check must not relabel it.
    for (const size of [100, 2752, 4096]) {
      const path = join(tempDir(), `garbage-${String(size)}.db`);
      writeFileSync(path, Buffer.alloc(size, 0x41));

      expect(() => openDb(path)).toThrow(/file is not a database/);
    }
  });

  it("still accepts a zero-byte file, which a crash before the first write leaves", () => {
    const path = join(tempDir(), "empty.db");
    writeFileSync(path, "");

    const db = openDb(path);
    try {
      expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("accepts a database whose header asks for 512-byte pages", () => {
    // The threshold comes from the header, not from SQLite's 4096-byte default.
    const path = join(tempDir(), "small-pages.db");
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA page_size = 512");
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
      db.exec("INSERT INTO t (name) VALUES ('x')");
    } finally {
      db.close();
    }
    expect(statSync(path).size).toBeLessThan(4096);

    const opened = openDb(path);
    openDbs.push(opened);
    expect(opened.prepare("SELECT name FROM t").get()).toEqual({ name: "x" });
  });
});
