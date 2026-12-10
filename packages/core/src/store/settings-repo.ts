import type { DatabaseSync } from "node:sqlite";
import { readString } from "./rows.js";
import { OWNER_USER_ID } from "./constants.js";

/** Key/JSON settings scoped to the owner. */
export class SettingsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  getRaw(key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value_json FROM settings WHERE user_id = ? AND key = ?")
      .get(this.userId, key);
    if (row === undefined) return undefined;
    return readString(row, "value_json");
  }

  get(key: string): unknown {
    const raw = this.getRaw(key);
    if (raw === undefined) return undefined;
    return JSON.parse(raw) as unknown;
  }

  set(key: string, value: unknown): void {
    const json = JSON.stringify(value);
    if (json === undefined) {
      throw new TypeError("settings value is not JSON-serializable");
    }
    this.db
      .prepare(
        `INSERT INTO settings (user_id, key, value_json) VALUES (?, ?, ?)
         ON CONFLICT (user_id, key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(this.userId, key, json);
  }

  delete(key: string): boolean {
    const result = this.db
      .prepare("DELETE FROM settings WHERE user_id = ? AND key = ?")
      .run(this.userId, key);
    return Number(result.changes) > 0;
  }
}
