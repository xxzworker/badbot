import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  migrations as defaultMigrations,
  readAppliedVersions,
  type Migration,
  type MigrationReader,
} from "./migrations.js";

/** Sub-directory of the data dir that holds pre-migration snapshots. */
export const BACKUP_DIR_NAME = "backups";
/** How many pre-migration backups this feature keeps. */
export const BACKUP_RETENTION = 3;

const BACKUP_PREFIX = "pibot-pre-v";
/** Only files this feature wrote are ever pruned. */
const BACKUP_PATTERN = /^pibot-pre-v\d+-\d{8}T\d{9}Z\.db$/;

export interface BackupDatabase extends MigrationReader {
  exec(sql: string): void;
}

export interface MigrationBackupOptions {
  dataDir: string;
  /** Default: the real migration list. */
  migrations?: readonly Migration[];
  /** How many backups to keep. Default: BACKUP_RETENTION */
  keep?: number;
  /** Wall clock. Default: Date.now */
  now?: () => number;
}

export interface MigrationBackupResult {
  status: "created" | "skipped";
  /** Set when nothing was written: `empty` = fresh database, `up-to-date` = nothing pending. */
  reason?: "empty" | "up-to-date";
  /** Absolute path of the snapshot (created only). */
  path?: string;
  /** Highest applied version before the pending migrations run (0 for a fresh DB). */
  fromVersion: number;
  /** Number of migrations that are about to run. */
  pending: number;
  /** Older snapshots deleted by retention. */
  removed: string[];
}

function utcStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return (
    `${String(date.getUTCFullYear()).padStart(4, "0")}` +
    `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}` +
    `${pad(date.getUTCMilliseconds(), 3)}Z`
  );
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Newest `keep` snapshots survive; everything older that this feature wrote is removed. */
function prune(dir: string, keep: number): string[] {
  const names = readdirSync(dir)
    .filter((name) => BACKUP_PATTERN.test(name))
    // The version prefix is not chronological (v10 sorts before v9); the fixed-width UTC
    // suffix is, even when retention spans several schema upgrades.
    .sort((left, right) => left.slice(left.lastIndexOf("-") + 1).localeCompare(right.slice(right.lastIndexOf("-") + 1)));
  if (names.length <= keep) return [];
  const removed: string[] = [];
  for (const name of names.slice(0, names.length - keep)) {
    const path = join(dir, name);
    try {
      rmSync(path, { force: true });
      removed.push(path);
    } catch {
      // Retention is best effort: a snapshot we cannot delete must not stop boot.
    }
  }
  return removed;
}

/**
 * Snapshot a non-empty database right before pending migrations run.
 *
 * `VACUUM INTO` copies committed pages through the WAL, so the snapshot is
 * consistent even though the live connection is in WAL mode and the newest
 * frames may not be checkpointed. Any failure throws: startup must abort rather
 * than migrate without a fallback copy.
 */
export function backupBeforeMigrations(
  db: BackupDatabase,
  options: MigrationBackupOptions,
): MigrationBackupResult {
  const list = options.migrations ?? defaultMigrations;
  const keep = Math.max(1, Math.trunc(options.keep ?? BACKUP_RETENTION));
  const now = options.now ?? Date.now;

  const applied = new Set(readAppliedVersions(db));
  const fromVersion = [...applied].reduce((max, version) => (version > max ? version : max), 0);
  const pending = list.filter((migration) => !applied.has(migration.version)).length;

  // A database with no schema_migrations rows is brand new: there is nothing to lose.
  if (applied.size === 0) {
    return { status: "skipped", reason: "empty", fromVersion: 0, pending, removed: [] };
  }
  if (pending === 0) {
    return { status: "skipped", reason: "up-to-date", fromVersion, pending: 0, removed: [] };
  }

  const dir = join(options.dataDir, BACKUP_DIR_NAME);
  const path = join(dir, `${BACKUP_PREFIX}${String(fromVersion)}-${utcStamp(now())}.db`);
  try {
    mkdirSync(dir, { recursive: true });
    // A bound parameter works too, but exec keeps this callable from the narrow
    // DatabaseSync mirror the admin CLI uses.
    db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  } catch (error) {
    throw new Error(
      `pre-migration backup failed (${path}); refusing to migrate without a backup: ${errorMessageOf(error)}`,
      { cause: error },
    );
  }

  return { status: "created", path, fromVersion, pending, removed: prune(dir, keep) };
}
