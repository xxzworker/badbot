import type { DatabaseSync } from "node:sqlite";
import { readNumber, readNullableString, readString, type Row } from "./rows.js";
import { OWNER_USER_ID } from "./constants.js";

export interface AuthSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string | null;
}

export interface NewAuthSession {
  id: string;
  tokenHash: string;
  label: string;
  createdAt?: number;
  lastSeenAt?: number;
  expiresAt: number;
  ip?: string | null;
}

const SELECT_COLUMNS =
  "id, user_id, token_hash, label, created_at, last_seen_at, expires_at, ip";

function toSession(row: Row): AuthSessionRecord {
  return {
    id: readString(row, "id"),
    userId: readString(row, "user_id"),
    tokenHash: readString(row, "token_hash"),
    label: readString(row, "label"),
    createdAt: readNumber(row, "created_at"),
    lastSeenAt: readNumber(row, "last_seen_at"),
    expiresAt: readNumber(row, "expires_at"),
    ip: readNullableString(row, "ip"),
  };
}

/** Browser sessions: only the SHA-256 of the cookie token is stored. */
export class AuthSessionsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  create(input: NewAuthSession): AuthSessionRecord {
    const now = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO auth_sessions
           (id, user_id, token_hash, label, created_at, last_seen_at, expires_at, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        this.userId,
        input.tokenHash,
        input.label,
        now,
        input.lastSeenAt ?? now,
        input.expiresAt,
        input.ip === undefined ? null : input.ip,
      );
    const row = this.get(input.id);
    if (row === undefined) {
      throw new Error(`auth session not found after insert: ${input.id}`);
    }
    return row;
  }

  get(id: string): AuthSessionRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM auth_sessions WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toSession(row);
  }

  getByTokenHash(tokenHash: string): AuthSessionRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM auth_sessions WHERE token_hash = ?`)
      .get(tokenHash);
    return row === undefined ? undefined : toSession(row);
  }

  listLive(now: number): AuthSessionRecord[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM auth_sessions
         WHERE user_id = ? AND expires_at > ?
         ORDER BY last_seen_at DESC, created_at DESC`,
      )
      .all(this.userId, now)
      .map(toSession);
  }

  touch(id: string, lastSeenAt: number, expiresAt: number, ip?: string | null): boolean {
    const assignments = ["last_seen_at = ?", "expires_at = ?"];
    const values: Array<string | number | null> = [lastSeenAt, expiresAt];
    if (ip !== undefined) {
      assignments.push("ip = ?");
      values.push(ip);
    }
    const result = this.db
      .prepare(
        `UPDATE auth_sessions SET ${assignments.join(", ")} WHERE user_id = ? AND id = ?`,
      )
      .run(...values, this.userId, id);
    return Number(result.changes) > 0;
  }

  delete(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM auth_sessions WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(result.changes) > 0;
  }

  /** Revoke every session except `keepId`. Returns the number of deleted rows. */
  deleteOthers(keepId: string): number {
    const result = this.db
      .prepare("DELETE FROM auth_sessions WHERE user_id = ? AND id != ?")
      .run(this.userId, keepId);
    return Number(result.changes);
  }

  deleteExpired(now: number): number {
    const result = this.db
      .prepare("DELETE FROM auth_sessions WHERE user_id = ? AND expires_at <= ?")
      .run(this.userId, now);
    return Number(result.changes);
  }
}
