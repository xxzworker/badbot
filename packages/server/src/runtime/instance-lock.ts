import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

const HEARTBEAT_INTERVAL_MS = 30_000;
/** Lock files this process holds; a lock naming our pid that is not in here is a leftover. */
const held = new Set<string>();
const STALE_AFTER_MS = 90_000;

export interface InstanceLockInfo {
  pid: number;
  hostname: string;
  url: string;
  startedAt: string;
  heartbeatAt: string;
}

export class InstanceLockError extends Error {
  readonly lock: InstanceLockInfo;
  readonly dataDir: string;

  constructor(dataDir: string, lock: InstanceLockInfo) {
    const address = lock.url === "" ? "地址未知" : lock.url;
    super(`数据目录 ${dataDir} 已被占用：pid ${lock.pid}，地址 ${address}`);
    this.name = "InstanceLockError";
    this.dataDir = dataDir;
    this.lock = lock;
  }
}

export interface InstanceLock {
  readonly path: string;
  readonly info: InstanceLockInfo;
  setUrl(url: string): void;
  release(): void;
}

function parseLock(raw: string): InstanceLockInfo | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (
      typeof record["pid"] !== "number" ||
      !Number.isInteger(record["pid"]) ||
      typeof record["hostname"] !== "string" ||
      typeof record["url"] !== "string" ||
      typeof record["startedAt"] !== "string" ||
      typeof record["heartbeatAt"] !== "string"
    ) {
      return undefined;
    }
    return {
      pid: record["pid"],
      hostname: record["hostname"],
      url: record["url"],
      startedAt: record["startedAt"],
      heartbeatAt: record["heartbeatAt"],
    };
  } catch {
    return undefined;
  }
}

export function readInstanceLock(dataDir: string): InstanceLockInfo | undefined {
  const path = join(dataDir, "pibot.lock");
  if (!existsSync(path)) return undefined;
  try {
    return parseLock(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function isInstanceLockStale(lock: InstanceLockInfo, now = Date.now()): boolean {
  if (lock.hostname !== hostname()) {
    const heartbeat = Date.parse(lock.heartbeatAt);
    return !Number.isFinite(heartbeat) || now - heartbeat > STALE_AFTER_MS;
  }
  // A busy or suspended local process can miss heartbeats and still own the database.
  try {
    process.kill(lock.pid, 0);
    return false;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "EPERM") return false;
    return true;
  }
}

function writeLock(path: string, info: InstanceLockInfo): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(info) + "\n", { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The atomic rename already removed the temporary file.
    }
  }
}

function readCurrent(path: string): InstanceLockInfo | undefined {
  try {
    return parseLock(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function acquireInstanceLock(dataDir: string): InstanceLock {
  const path = join(dataDir, "pibot.lock");
  const now = new Date().toISOString();
  const info: InstanceLockInfo = {
    pid: process.pid,
    hostname: hostname(),
    url: "",
    startedAt: now,
    heartbeatAt: now,
  };
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(info) + "\n");
      } finally {
        closeSync(fd);
      }
      held.add(path);
      break;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || (error as { code?: unknown }).code !== "EEXIST") throw error;
      const current = readCurrent(path);
      // A restarted container keeps its hostname and often gets the same pid again: a lock naming our
      // own pid that this process did not take is left over from before the restart.
      const leftover = current !== undefined && current.pid === process.pid && current.hostname === hostname() && !held.has(path);
      if (current !== undefined && !leftover && !isInstanceLockStale(current)) throw new InstanceLockError(dataDir, current);
      try {
        unlinkSync(path);
      } catch (unlinkError) {
        if (typeof unlinkError === "object" && unlinkError !== null && "code" in unlinkError && (unlinkError as { code?: unknown }).code === "ENOENT") continue;
        throw unlinkError;
      }
    }
  }

  let released = false;
  const heartbeat = (): void => {
    if (released) return;
    const current = readCurrent(path);
    if (current === undefined || current.pid !== process.pid) return;
    info.heartbeatAt = new Date().toISOString();
    writeLock(path, info);
  };
  const timer = setInterval(heartbeat, HEARTBEAT_INTERVAL_MS);
  timer.unref();
  const release = (): void => {
    if (released) return;
    released = true;
    clearInterval(timer);
    process.removeListener("exit", release);
    held.delete(path);
    const current = readCurrent(path);
    if (current?.pid !== process.pid) return;
    try {
      unlinkSync(path);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT") return;
      throw error;
    }
  };
  process.once("exit", release);
  return {
    path,
    info,
    setUrl(url) {
      if (released) return;
      const current = readCurrent(path);
      if (current?.pid !== process.pid) return;
      info.url = url;
      info.heartbeatAt = new Date().toISOString();
      writeLock(path, info);
    },
    release() {
      release();
    },
  };
}

export const INSTANCE_LOCK_STALE_AFTER_MS = STALE_AFTER_MS;
