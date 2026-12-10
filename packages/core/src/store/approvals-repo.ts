import type { DatabaseSync } from "node:sqlite";
import { readNullableNumber, readNumber, readString, type Row } from "./rows.js";

export type ApprovalStatus = "pending" | "allow" | "deny" | "timeout";

/** A human can only answer allow/deny; timeout is set by expiry. */
export type ApprovalDecision = "allow" | "deny";

export interface Approval {
  id: string;
  botId: string;
  command: string;
  reason: string;
  status: ApprovalStatus;
  createdAt: number;
  resolvedAt: number | null;
}

export interface NewApproval {
  id: string;
  botId: string;
  command: string;
  reason: string;
  /** defaults to Date.now() */
  createdAt?: number;
}

const SELECT_COLUMNS =
  "id, bot_id, command, reason, status, created_at, resolved_at";

function parseApprovalStatus(value: string): ApprovalStatus {
  switch (value) {
    case "pending":
    case "allow":
    case "deny":
    case "timeout":
      return value;
    default:
      throw new Error(`unknown approval status in database: ${value}`);
  }
}

function toApproval(row: Row): Approval {
  return {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    command: readString(row, "command"),
    reason: readString(row, "reason"),
    status: parseApprovalStatus(readString(row, "status")),
    createdAt: readNumber(row, "created_at"),
    resolvedAt: readNullableNumber(row, "resolved_at"),
  };
}

/** Pending shell-command approvals, scoped to one user. */
export class ApprovalsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = "local") {
    this.db = db;
    this.userId = userId;
  }

  create(input: NewApproval): Approval {
    const existing = this.db
      .prepare("SELECT 1 AS present FROM approvals WHERE user_id = ? AND id = ?")
      .get(this.userId, input.id);
    if (existing !== undefined) {
      throw new Error(`approval already exists: ${input.id}`);
    }

    this.db
      .prepare(
        `INSERT INTO approvals
           (id, user_id, bot_id, command, reason, status, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.id,
        this.userId,
        input.botId,
        input.command,
        input.reason,
        "pending",
        input.createdAt ?? Date.now(),
      );

    const approval = this.get(input.id);
    if (approval === undefined) {
      throw new Error(`approval not found after insert: ${input.id}`);
    }
    return approval;
  }

  get(id: string): Approval | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM approvals WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toApproval(row);
  }

  /** Only a pending approval can be resolved, and only once. */
  resolve(id: string, decision: ApprovalDecision): boolean {
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = ?, resolved_at = ?
         WHERE user_id = ? AND id = ? AND status = ?`,
      )
      .run(decision, Date.now(), this.userId, id, "pending");
    return Number(result.changes) > 0;
  }

  /** Resolve one pending approval as a timeout. */
  timeout(id: string, resolvedAt = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = ?, resolved_at = ?
         WHERE user_id = ? AND id = ? AND status = ?`,
      )
      .run("timeout", resolvedAt, this.userId, id, "pending");
    return Number(result.changes) > 0;
  }

  listPending(): Approval[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM approvals
         WHERE user_id = ? AND status = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(this.userId, "pending")
      .map(toApproval);
  }

  /** Marks pending approvals created more than `ms` before `now` as timeout. */
  expireOlderThan(ms: number, now: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`ms must be a non-negative number, got ${String(ms)}`);
    }
    const cutoff = now - ms;
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = ?, resolved_at = ?
         WHERE user_id = ? AND status = ? AND created_at < ?`,
      )
      .run("timeout", now, this.userId, "pending", cutoff);
    return Number(result.changes);
  }
}
