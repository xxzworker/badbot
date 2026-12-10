import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireInstanceLock,
  INSTANCE_LOCK_STALE_AFTER_MS,
  isInstanceLockStale,
  readInstanceLock,
  InstanceLockError,
} from "./instance-lock.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tempDir(): string {
  const directory = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "pibot-lock-"));
  directories.push(directory);
  return directory;
}

describe("instance lock", () => {
  it("removes its exit listener when the lock is released", () => {
    const directory = tempDir();
    const listenersBefore = process.listenerCount("exit");
    const lock = acquireInstanceLock(directory);
    try {
      expect(process.listenerCount("exit")).toBe(listenersBefore + 1);
    } finally {
      lock.release();
    }
    expect(process.listenerCount("exit")).toBe(listenersBefore);
  });

  it("writes a lock and removes only its own lock on release", () => {
    const dataDir = tempDir();
    const lock = acquireInstanceLock(dataDir);
    expect(readInstanceLock(dataDir)).toMatchObject({ pid: process.pid, hostname: hostname(), url: "" });
    lock.setUrl("http://127.0.0.1:8787");
    expect(JSON.parse(readFileSync(join(dataDir, "pibot.lock"), "utf8"))).toMatchObject({ url: "http://127.0.0.1:8787" });
    expect(() => acquireInstanceLock(dataDir)).toThrow(InstanceLockError);
    lock.release();
    expect(readInstanceLock(dataDir)).toBeUndefined();
  });

  it("treats a dead process as stale on the same host", () => {
    const lock = {
      pid: 123,
      hostname: hostname(),
      url: "http://127.0.0.1:8787",
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    };
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not found"), { code: "ESRCH" });
    });
    expect(isInstanceLockStale(lock)).toBe(true);
  });

  it("takes over a fresh lock naming our own pid that this process does not hold (container restart)", () => {
    const dataDir = tempDir();
    const now = new Date().toISOString();
    writeFileSync(join(dataDir, "pibot.lock"), JSON.stringify({ pid: process.pid, hostname: hostname(), url: "", startedAt: now, heartbeatAt: now }));
    const lock = acquireInstanceLock(dataDir);
    expect(() => acquireInstanceLock(dataDir)).toThrow(InstanceLockError);
    lock.release();
  });

  it("treats a heartbeat older than 90 seconds as stale", () => {
    const now = Date.now();
    const lock = {
      pid: process.pid,
      hostname: "another-container-host",
      url: "",
      startedAt: new Date(now - INSTANCE_LOCK_STALE_AFTER_MS).toISOString(),
      heartbeatAt: new Date(now - INSTANCE_LOCK_STALE_AFTER_MS - 1).toISOString(),
    };
    expect(isInstanceLockStale(lock, now)).toBe(true);
  });

  it("keeps a live local process locked even when its heartbeat was delayed", () => {
    const lock = {
      pid: process.pid,
      hostname: hostname(),
      url: "http://127.0.0.1:8787",
      startedAt: new Date(0).toISOString(),
      heartbeatAt: new Date(0).toISOString(),
    };
    expect(isInstanceLockStale(lock)).toBe(false);
  });

  it("replaces an expired lock before opening the database", () => {
    const dataDir = tempDir();
    const path = join(dataDir, "pibot.lock");
    writeFileSync(
      path,
      JSON.stringify({
        pid: process.pid,
        hostname: "another-container-host",
        url: "http://old",
        startedAt: new Date(0).toISOString(),
        heartbeatAt: new Date(0).toISOString(),
      }),
    );
    const lock = acquireInstanceLock(dataDir);
    expect(readInstanceLock(dataDir)?.pid).toBe(process.pid);
    lock.release();
  });
});
