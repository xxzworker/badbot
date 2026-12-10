import { closeSync, openSync, readSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface OpenDbOptions {
  /** Maximum time SQLite waits for a lock, in milliseconds. */
  busyTimeoutMs?: number;
}

export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

const MEMORY_PATH = ":memory:";

/** SQLite's own default page size, and the smallest one it can use. */
const DEFAULT_PAGE_BYTES = 4096;
const MIN_PAGE_BYTES = 512;
const HEADER_BYTES = 100;

/** First 100 bytes of a file-backed database, or undefined when the file is shorter than a header. */
function readDatabaseHeader(path: string, size: number): Buffer | undefined {
  if (size < HEADER_BYTES) return undefined;
  const header = Buffer.alloc(HEADER_BYTES);
  const fd = openSync(path, "r");
  try {
    if (readSync(fd, header, 0, HEADER_BYTES, 0) < HEADER_BYTES) return undefined;
  } finally {
    closeSync(fd);
  }
  return header;
}

/**
 * Page size from a database header. The header is the only place that knows: a file
 * written with 512-byte pages must not be refused for being under SQLite's default.
 */
function pageSizeOf(header: Buffer): number {
  // 1 stands for 65536, which does not fit in the 16-bit field.
  const raw = header.readUInt16BE(16);
  if (raw === 1) return 65536;
  const powerOfTwo = raw >= MIN_PAGE_BYTES && raw <= 32768 && (raw & (raw - 1)) === 0;
  return powerOfTwo ? raw : DEFAULT_PAGE_BYTES;
}

function truncatedDatabaseError(path: string, size: number): Error {
  return new Error(
    `数据库文件 ${path} 只有 ${String(size)} 字节，不是一个能打开的 SQLite 数据库；` +
      "SQLite 会把这种文件当成全新数据库并覆盖。已拒绝启动：请从备份恢复这个文件，" +
      "或确认里面的数据可以丢弃后再手动删除它。",
  );
}

/**
 * SQLite reads a file it cannot fit one page into as an *empty* database, so a
 * truncated file was silently replaced by a fresh schema on the next boot — the
 * data gone and nothing said so. Refuse that shape by name.
 *
 * A zero-byte file is the normal result of a crash between create and first write,
 * and a file with no SQLite magic is not a database at all: SQLite reports that
 * itself ("file is not a database"), so it keeps its own wording there.
 */
function assertNotTruncatedDatabase(path: string): void {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return; // no file yet: SQLite creates it
  }
  if (size === 0) return;
  const header = readDatabaseHeader(path, size);
  if (header === undefined) throw truncatedDatabaseError(path, size);
  if (header.toString("latin1", 0, 15) !== "SQLite format 3") return;
  if (size < pageSizeOf(header)) throw truncatedDatabaseError(path, size);
}

/**
 * Opens a SQLite database with the pragmas this project relies on: WAL for
 * file-backed databases (the memory database cannot use it), foreign key
 * enforcement, and a busy timeout so concurrent writers wait instead of
 * failing immediately.
 */
export function openDb(path: string, options: OpenDbOptions = {}): DatabaseSync {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError(
      `busyTimeoutMs must be a non-negative integer, got ${String(busyTimeoutMs)}`,
    );
  }

  if (path !== MEMORY_PATH) assertNotTruncatedDatabase(path);

  const db = new DatabaseSync(path);
  try {
    if (path !== MEMORY_PATH) {
      db.exec("PRAGMA journal_mode = WAL");
    }
    db.exec("PRAGMA foreign_keys = ON");
    // PRAGMA does not accept bound parameters; the value is a validated integer.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Refuse to continue booting when the SQLite file fails its integrity check. */
export function assertIntegrity(
  db: DatabaseSync,
  databasePath: string,
  backupPath: string | undefined,
): void {
  const backup = backupPath ?? "(no pre-migration backup)";
  try {
    const row = db.prepare("PRAGMA integrity_check").get();
    const result = row === undefined ? undefined : row["integrity_check"];
    if (result === "ok") return;
    throw new Error(`result was ${String(result)}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`database integrity check failed for ${databasePath}; backup ${backup}: ${detail}`);
  }
}

/**
 * Runs `fn` inside a single write transaction. Any thrown error rolls the
 * transaction back and is rethrown unchanged. Nested calls are rejected: SQLite
 * has no nested transactions, and silently joining the outer one would make
 * rollback semantics ambiguous.
 */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    throw new Error(
      "inTransaction() cannot be nested: this connection already has an active transaction",
    );
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    rollback(db, error);
    throw error;
  }
}

function rollback(db: DatabaseSync, cause: unknown): void {
  if (!db.isTransaction) {
    return;
  }
  try {
    db.exec("ROLLBACK");
  } catch (rollbackError) {
    throw new AggregateError(
      [cause, rollbackError],
      "transaction failed and rollback also failed; the connection may still be inside a transaction",
      { cause },
    );
  }
}
