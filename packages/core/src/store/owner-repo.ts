import type { DatabaseSync } from "node:sqlite";
import { readNullableNumber, readNumber, readNullableString, readString, type Row } from "./rows.js";
import { OWNER_USER_ID } from "./constants.js";

export interface OwnerRecord {
  userId: string;
  passwordHash: string;
  displayName: string;
  avatar: string | null;
  preferencesJson: string;
  createdAt: number;
  totpSecret: string | null;
  totpLastUsedStep: number | null;
}

export interface NewOwner {
  passwordHash: string;
  displayName: string;
  avatar?: string | null;
  preferencesJson: string;
  createdAt?: number;
}

export interface OwnerProfilePatch {
  displayName?: string;
  avatar?: string | null;
  preferencesJson?: string;
}

const SELECT_COLUMNS =
  "user_id, password_hash, display_name, avatar, preferences_json, created_at, totp_secret, totp_last_used_step";

function toOwner(row: Row): OwnerRecord {
  return {
    userId: readString(row, "user_id"),
    passwordHash: readString(row, "password_hash"),
    displayName: readString(row, "display_name"),
    avatar: readNullableString(row, "avatar"),
    preferencesJson: readString(row, "preferences_json"),
    createdAt: readNumber(row, "created_at"),
    totpSecret: readNullableString(row, "totp_secret"),
    totpLastUsedStep: readNullableNumber(row, "totp_last_used_step"),
  };
}

/** Single-row owner account, keyed by user_id. */
export class OwnerRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  get(): OwnerRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM owner WHERE user_id = ?`)
      .get(this.userId);
    return row === undefined ? undefined : toOwner(row);
  }

  create(input: NewOwner): OwnerRecord {
    if (this.get() !== undefined) {
      throw new Error(`owner already exists: ${this.userId}`);
    }
    this.db
      .prepare(
        `INSERT INTO owner
           (user_id, password_hash, display_name, avatar, preferences_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.userId,
        input.passwordHash,
        input.displayName,
        input.avatar === undefined ? null : input.avatar,
        input.preferencesJson,
        input.createdAt ?? Date.now(),
      );
    const owner = this.get();
    if (owner === undefined) {
      throw new Error("owner not found after insert");
    }
    return owner;
  }

  updateProfile(patch: OwnerProfilePatch): OwnerRecord | undefined {
    const assignments: string[] = [];
    const values: Array<string | null> = [];
    if (patch.displayName !== undefined) {
      assignments.push("display_name = ?");
      values.push(patch.displayName);
    }
    if (patch.avatar !== undefined) {
      assignments.push("avatar = ?");
      values.push(patch.avatar);
    }
    if (patch.preferencesJson !== undefined) {
      assignments.push("preferences_json = ?");
      values.push(patch.preferencesJson);
    }
    if (assignments.length === 0) {
      return this.get();
    }
    this.db
      .prepare(`UPDATE owner SET ${assignments.join(", ")} WHERE user_id = ?`)
      .run(...values, this.userId);
    return this.get();
  }

  setPasswordHash(passwordHash: string): boolean {
    const result = this.db
      .prepare("UPDATE owner SET password_hash = ? WHERE user_id = ?")
      .run(passwordHash, this.userId);
    return Number(result.changes) > 0;
  }

  setTotp(secret: string | null, lastUsedStep: number | null = null): boolean {
    const result = this.db
      .prepare("UPDATE owner SET totp_secret = ?, totp_last_used_step = ? WHERE user_id = ?")
      .run(secret, lastUsedStep, this.userId);
    return Number(result.changes) > 0;
  }

  setTotpLastUsedStep(step: number): boolean {
    const result = this.db
      .prepare(
        "UPDATE owner SET totp_last_used_step = ? WHERE user_id = ? " +
          "AND (totp_last_used_step IS NULL OR totp_last_used_step < ?)",
      )
      .run(step, this.userId, step);
    return Number(result.changes) > 0;
  }
}
