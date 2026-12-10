import type { DatabaseSync } from "node:sqlite";
import { readNumber, readNullableNumber, readString, type Row } from "./rows.js";
import { OWNER_USER_ID } from "./constants.js";

export interface ApiTokenRecord {
  id: string;
  userId: string;
  tokenHash: string;
  label: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface NewApiToken {
  id: string;
  tokenHash: string;
  label: string;
  prefix: string;
  createdAt?: number;
}

const SELECT_COLUMNS =
  "id, user_id, token_hash, label, prefix, created_at, last_used_at";

function toToken(row: Row): ApiTokenRecord {
  return {
    id: readString(row, "id"),
    userId: readString(row, "user_id"),
    tokenHash: readString(row, "token_hash"),
    label: readString(row, "label"),
    prefix: readString(row, "prefix"),
    createdAt: readNumber(row, "created_at"),
    lastUsedAt: readNullableNumber(row, "last_used_at"),
  };
}

/** Script API tokens: only the SHA-256 of the secret is stored. */
export class ApiTokensRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  create(input: NewApiToken): ApiTokenRecord {
    this.db
      .prepare(
        `INSERT INTO api_tokens
           (id, user_id, token_hash, label, prefix, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.id,
        this.userId,
        input.tokenHash,
        input.label,
        input.prefix,
        input.createdAt ?? Date.now(),
      );
    const row = this.get(input.id);
    if (row === undefined) {
      throw new Error(`api token not found after insert: ${input.id}`);
    }
    return row;
  }

  get(id: string): ApiTokenRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM api_tokens WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toToken(row);
  }

  getByTokenHash(tokenHash: string): ApiTokenRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM api_tokens WHERE token_hash = ?`)
      .get(tokenHash);
    return row === undefined ? undefined : toToken(row);
  }

  list(): ApiTokenRecord[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM api_tokens
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all(this.userId)
      .map(toToken);
  }

  delete(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM api_tokens WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(result.changes) > 0;
  }

  touchLastUsed(id: string, at: number): boolean {
    const result = this.db
      .prepare("UPDATE api_tokens SET last_used_at = ? WHERE user_id = ? AND id = ?")
      .run(at, this.userId, id);
    return Number(result.changes) > 0;
  }
}
