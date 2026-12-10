import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databasePath, openDb } from "@pibot/core";
import * as core from "@pibot/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerConfig } from "../config.js";
import { createStorage } from "./storage.js";

/**
 * qf-store: boot on a data dir or database the process cannot write.
 *
 * The report (qa-store-recovery, problem 6) saw the raw SQLite text
 * ("attempt to write a readonly database") and a bare EROFS during boot. Startup
 * now checks the data dir and the database files before the instance lock and
 * exits with a Chinese explanation of how to fix it.
 */

/** Runs as root bypass every permission bit, so these cases prove nothing there. */
const permissionChecksWork = process.getuid?.() !== 0;

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-qf-store-storage-"));
  tempDirs.push(dir);
  return dir;
}

function config(dataDir: string): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    busyMode: "steer",
    bots: [{ id: "main", name: "管家" }],
    trustProxy: false,
    trustedProxies: [],
    sessionIdleMinutes: 0,
    contextBudgetTokens: 0,
    cacheRetention: "short",
    localLogin: false,
  };
}

function boot(dataDir: string): ReturnType<typeof createStorage> {
  return createStorage({ core, config: config(dataDir), fakeModelEnabled: false, allowPrivateFetch: false });
}

/** A real database file, closed, ready to be damaged or made read-only. */
function seededDatabase(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = databasePath(dir);
  const db = openDb(path);
  db.close();
  return path;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    chmodSync(dir, 0o755);
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        chmodSync(`${join(dir, "pibot.db")}${suffix}`, 0o644);
      } catch {
        // not created
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("startup on unwritable storage", () => {
  it.skipIf(!permissionChecksWork)("refuses a data dir that cannot be created, with a chown hint", () => {
    const parent = tempDir();
    chmodSync(parent, 0o555);
    const dataDir = join(parent, "data");
    try {
      expect(() => boot(dataDir)).toThrow(/数据目录不可写/);
      expect(() => boot(dataDir)).toThrow(new RegExp(`chown -R .+ ${dataDir}`));
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it.skipIf(!permissionChecksWork)("refuses a read-only database file, naming it", () => {
    const dir = tempDir();
    const path = seededDatabase(dir);
    chmodSync(path, 0o444);

    expect(() => boot(dir)).toThrow(/数据目录不可写/);
    expect(() => boot(dir)).toThrow(new RegExp(path));
    // Nothing was written into the database while refusing.
    expect(statSync(path).size).toBeGreaterThan(0);
  });

  it.skipIf(!permissionChecksWork)("refuses a read-only -wal file", () => {
    const dir = tempDir();
    const path = seededDatabase(dir);
    writeFileSync(`${path}-wal`, "");
    chmodSync(`${path}-wal`, 0o444);

    expect(() => boot(dir)).toThrow(/数据目录不可写/);
    expect(() => boot(dir)).toThrow(/-wal/);
  });
});

describe("startup on a damaged database file", () => {
  it("refuses a sub-page file instead of silently creating a fresh database", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const path = databasePath(dir);
    const db = openDb(path);
    db.close();
    truncateSync(path, 2048);
    const before = readFileSync(path);

    expect(() => boot(dir)).toThrow(/不是一个能打开的 SQLite 数据库/);
    expect(() => boot(dir)).toThrow(/请从备份恢复/);
    // The damaged file is left for the operator, and boot did not leave a lock behind.
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(join(dir, "pibot.lock"))).toBe(false);
  });
});

describe("startup on writable storage", () => {
  it("boots, opens the database and takes the instance lock", () => {
    const dir = tempDir();
    const storage = boot(dir);
    try {
      expect(storage.db.isOpen).toBe(true);
      expect(readFileSync(databasePath(dir)).byteLength).toBeGreaterThan(0);
      expect(existsSync(join(dir, "pibot.lock"))).toBe(true);
    } finally {
      storage.db.close();
      storage.instanceLock.release();
    }
  });
});
