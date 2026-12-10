import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertIntegrity,
  DEFAULT_BUSY_TIMEOUT_MS,
  inTransaction,
  openDb,
  type OpenDbOptions,
} from "./db.js";
import { closeQuietly, createTempDb, type TempDb } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];
const tempDbs: TempDb[] = [];

function open(path = ":memory:", options?: OpenDbOptions): DatabaseSync {
  const db = openDb(path, options);
  openDbs.push(db);
  return db;
}

function tempDb(): TempDb {
  const temp = createTempDb();
  tempDbs.push(temp);
  return temp;
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
  for (const temp of tempDbs.splice(0)) {
    temp.cleanup();
  }
});

describe("openDb", () => {
  it("opens an in-memory database", () => {
    const db = open();
    expect(db.isOpen).toBe(true);
  });

  it("runs basic SQL against an in-memory database", () => {
    const db = open();
    db.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    db.prepare("INSERT INTO sample (value) VALUES (?)").run("hello");
    expect(db.prepare("SELECT value FROM sample").get()).toEqual({ value: "hello" });
  });

  it("enables WAL for file-backed databases", () => {
    const db = open(tempDb().path);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  });

  it("leaves the in-memory journal mode alone", () => {
    const db = open();
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "memory" });
  });

  it("enables foreign key enforcement", () => {
    const db = open();
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  it("applies the default busy timeout", () => {
    const db = open();
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({
      timeout: DEFAULT_BUSY_TIMEOUT_MS,
    });
  });

  it("applies a custom busy timeout", () => {
    const db = open(":memory:", { busyTimeoutMs: 1_234 });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 1_234 });
  });

  it("rejects a negative busy timeout before opening", () => {
    expect(() => openDb(":memory:", { busyTimeoutMs: -1 })).toThrow(RangeError);
  });

  it("rejects a fractional busy timeout", () => {
    expect(() => openDb(":memory:", { busyTimeoutMs: 1.5 })).toThrow(
      /non-negative integer/,
    );
  });

  it("persists data across close and reopen", () => {
    const temp = tempDb();
    const first = open(temp.path);
    first.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    first.prepare("INSERT INTO sample (value) VALUES (?)").run("kept");
    closeQuietly(first);

    const second = open(temp.path);
    expect(second.prepare("SELECT value FROM sample").all()).toEqual([{ value: "kept" }]);
  });
});

describe("inTransaction", () => {
  it("commits and returns the callback result", () => {
    const db = open();
    db.exec("CREATE TABLE sample (value TEXT NOT NULL)");

    const result = inTransaction(db, () => {
      db.prepare("INSERT INTO sample (value) VALUES (?)").run("a");
      return 42;
    });

    expect(result).toBe(42);
    expect(db.prepare("SELECT value FROM sample").all()).toEqual([{ value: "a" }]);
    expect(db.isTransaction).toBe(false);
  });

  it("rolls back and rethrows the original error", () => {
    const db = open();
    db.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    const failure = new Error("boom");

    let caught: unknown;
    try {
      inTransaction(db, () => {
        db.prepare("INSERT INTO sample (value) VALUES (?)").run("a");
        throw failure;
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(db.prepare("SELECT value FROM sample").all()).toEqual([]);
    expect(db.isTransaction).toBe(false);
  });

  it("rejects nested transactions with a clear error", () => {
    const db = open();
    inTransaction(db, () => {
      expect(() => inTransaction(db, () => undefined)).toThrow(/cannot be nested/);
    });
    expect(db.isTransaction).toBe(false);
  });

  it("remains usable after a rollback", () => {
    const db = open();
    db.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    expect(() =>
      inTransaction(db, () => {
        throw new Error("fail");
      }),
    ).toThrow("fail");

    inTransaction(db, () => {
      db.prepare("INSERT INTO sample (value) VALUES (?)").run("after");
    });
    expect(db.prepare("SELECT value FROM sample").all()).toEqual([{ value: "after" }]);
  });
});

describe("assertIntegrity", () => {
  it("accepts a healthy SQLite database", () => {
    const db = open();
    expect(() => assertIntegrity(db, "/tmp/pibot.db", "/tmp/backup.db")).not.toThrow();
  });

  it("names the database and backup when integrity fails", () => {
    const fake = {
      prepare: () => ({ get: () => ({ integrity_check: "*** in database main ***" }) }),
    } as unknown as DatabaseSync;
    expect(() => assertIntegrity(fake, "/tmp/bad.db", "/tmp/backup.db")).toThrow(
      /bad\.db.*backup\.db/,
    );
  });
});
