import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { inTransaction } from "./db.js";
import {
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  type Row,
} from "./rows.js";

export type JobStatus = "running" | "succeeded" | "failed" | "cancelled" | "unknown";

export interface Job {
  id: string;
  botId: string;
  kind: string;
  title: string;
  status: JobStatus;
  progress: number | null;
  spec: unknown;
  logPath: string | null;
  exitCode: number | null;
  ownerToken: string | null;
  startedAt: number | null;
  endedAt: number | null;
  /** When the result was handed to the bot; null while it is still owed. */
  deliveredAt: number | null;
}

export interface NewJob {
  id: string;
  botId: string;
  kind: string;
  title: string;
  /** defaults to "running" */
  status?: JobStatus;
  progress?: number | null;
  spec: unknown;
  logPath?: string | null;
  exitCode?: number | null;
  ownerToken?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  deliveredAt?: number | null;
}

/** Only the fields present are written; `null` clears a nullable column. */
export type JobUpdate = Partial<Omit<NewJob, "id" | "botId">>;

const SELECT_COLUMNS =
  "id, bot_id, kind, title, status, progress, spec_json, log_path, exit_code, " +
  "owner_token, started_at, ended_at, delivered_at";

const ORDER_NEWEST_FIRST = "ORDER BY COALESCE(started_at, -1) DESC, id DESC";
const ORDER_OLDEST_FIRST = "ORDER BY COALESCE(started_at, -1) ASC, id ASC";

function parseJobStatus(value: string): JobStatus {
  switch (value) {
    case "running":
    case "succeeded":
    case "failed":
    case "cancelled":
    case "unknown":
      return value;
    default:
      throw new Error(`unknown job status in database: ${value}`);
  }
}

function serializeSpec(spec: unknown): string {
  const json = JSON.stringify(spec);
  return json === undefined ? "null" : json;
}

function toJob(row: Row): Job {
  const rawSpec = readString(row, "spec_json");
  const spec: unknown = JSON.parse(rawSpec);
  return {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    kind: readString(row, "kind"),
    title: readString(row, "title"),
    status: parseJobStatus(readString(row, "status")),
    progress: readNullableNumber(row, "progress"),
    spec,
    logPath: readNullableString(row, "log_path"),
    exitCode: readNullableNumber(row, "exit_code"),
    ownerToken: readNullableString(row, "owner_token"),
    startedAt: readNullableNumber(row, "started_at"),
    endedAt: readNullableNumber(row, "ended_at"),
    deliveredAt: readNullableNumber(row, "delivered_at"),
  };
}

/** App state for background shell jobs, scoped to one user. */
export class JobsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = "local") {
    this.db = db;
    this.userId = userId;
  }

  create(input: NewJob): Job {
    const existing = this.db
      .prepare("SELECT 1 AS present FROM jobs WHERE user_id = ? AND id = ?")
      .get(this.userId, input.id);
    if (existing !== undefined) {
      throw new Error(`job already exists: ${input.id}`);
    }

    this.db
      .prepare(
        `INSERT INTO jobs
           (id, user_id, bot_id, kind, title, status, progress, spec_json, log_path,
            exit_code, owner_token, started_at, ended_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        this.userId,
        input.botId,
        input.kind,
        input.title,
        input.status ?? "running",
        input.progress ?? null,
        serializeSpec(input.spec),
        input.logPath ?? null,
        input.exitCode ?? null,
        input.ownerToken ?? null,
        input.startedAt ?? null,
        input.endedAt ?? null,
        input.deliveredAt ?? null,
      );

    const job = this.get(input.id);
    if (job === undefined) {
      throw new Error(`job not found after insert: ${input.id}`);
    }
    return job;
  }

  get(id: string): Job | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM jobs WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toJob(row);
  }

  update(id: string, patch: JobUpdate): boolean {
    const assignments: string[] = [];
    const values: SQLInputValue[] = [];

    if (patch.kind !== undefined) {
      assignments.push("kind = ?");
      values.push(patch.kind);
    }
    if (patch.title !== undefined) {
      assignments.push("title = ?");
      values.push(patch.title);
    }
    if (patch.status !== undefined) {
      assignments.push("status = ?");
      values.push(patch.status);
    }
    if (patch.progress !== undefined) {
      assignments.push("progress = ?");
      values.push(patch.progress);
    }
    if (patch.spec !== undefined) {
      assignments.push("spec_json = ?");
      values.push(serializeSpec(patch.spec));
    }
    if (patch.logPath !== undefined) {
      assignments.push("log_path = ?");
      values.push(patch.logPath);
    }
    if (patch.exitCode !== undefined) {
      assignments.push("exit_code = ?");
      values.push(patch.exitCode);
    }
    if (patch.ownerToken !== undefined) {
      assignments.push("owner_token = ?");
      values.push(patch.ownerToken);
    }
    if (patch.startedAt !== undefined) {
      assignments.push("started_at = ?");
      values.push(patch.startedAt);
    }
    if (patch.endedAt !== undefined) {
      assignments.push("ended_at = ?");
      values.push(patch.endedAt);
    }
    if (patch.deliveredAt !== undefined) {
      assignments.push("delivered_at = ?");
      values.push(patch.deliveredAt);
    }

    if (assignments.length === 0) {
      return false;
    }

    const result = this.db
      .prepare(
        `UPDATE jobs SET ${assignments.join(", ")} WHERE user_id = ? AND id = ?`,
      )
      .run(...values, this.userId, id);
    return Number(result.changes) > 0;
  }

  /** Transfer a finished result to another queue on this database, atomically with its receipt. */
  acceptResult(id: string, save: () => void, acceptedAt = Date.now()): void {
    inTransaction(this.db, () => {
      const job = this.get(id);
      if (job === undefined || job.status === "running") throw new Error("completed job not found");
      save();
      this.update(id, { deliveredAt: acceptedAt });
    });
  }

  listByBot(botId: string): Job[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM jobs
         WHERE user_id = ? AND bot_id = ?
         ${ORDER_NEWEST_FIRST}`,
      )
      .all(this.userId, botId)
      .map(toJob);
  }

  listRunning(): Job[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM jobs
         WHERE user_id = ? AND status = ?
         ${ORDER_OLDEST_FIRST}`,
      )
      .all(this.userId, "running")
      .map(toJob);
  }

  /** Ended jobs whose result never reached their bot, oldest first; only those ended since `since`. */
  listUndelivered(since: number): Job[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM jobs
         WHERE user_id = ? AND status <> ? AND delivered_at IS NULL AND COALESCE(ended_at, started_at, 0) >= ?
         ${ORDER_OLDEST_FIRST}`,
      )
      .all(this.userId, "running", since)
      .map(toJob);
  }

  /** Ended jobs that still have a log and ended before `before` (log retention). */
  listLogsEndedBefore(before: number): Job[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM jobs
         WHERE user_id = ? AND status <> ? AND log_path IS NOT NULL AND COALESCE(ended_at, started_at, 0) < ?
         ${ORDER_OLDEST_FIRST}`,
      )
      .all(this.userId, "running", before)
      .map(toJob);
  }

  /** Jobs a previous process left running, now marked unknown. */
  listUnknown(): Job[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM jobs
         WHERE user_id = ? AND status = ?
         ${ORDER_OLDEST_FIRST}`,
      )
      .all(this.userId, "unknown")
      .map(toJob);
  }

  /**
   * A restart cannot know whether a command with side effects was executed, so
   * running jobs are never retried automatically; they are marked unknown for
   * the upper layer to report to the user. Returns the number of jobs marked.
   */
  recoverAfterRestart(): number {
    const result = this.db
      .prepare("UPDATE jobs SET status = ? WHERE user_id = ? AND status = ?")
      .run("unknown", this.userId, "running");
    return Number(result.changes);
  }
}
