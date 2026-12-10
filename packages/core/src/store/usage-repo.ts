import type { DatabaseSync } from "node:sqlite";
import type { UsageRow } from "@pibot/protocol";
import { readNumber, readString, type Row } from "./rows.js";
import { OWNER_USER_ID } from "./constants.js";

export interface UsageDelta {
  date: string;
  botId: string;
  model: string;
  turns?: number;
  images?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

const SELECT_COLUMNS =
  "date, bot_id, model, turns, images, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd";

function toRow(row: Row): UsageRow {
  return {
    date: readString(row, "date"),
    botId: readString(row, "bot_id"),
    model: readString(row, "model"),
    turns: readNumber(row, "turns"),
    images: readNumber(row, "images"),
    inputTokens: readNumber(row, "input_tokens"),
    outputTokens: readNumber(row, "output_tokens"),
    cacheReadTokens: readNumber(row, "cache_read_tokens"),
    cacheWriteTokens: readNumber(row, "cache_write_tokens"),
    costUsd: readNumber(row, "cost_usd"),
  };
}

/** Local calendar date (YYYY-MM-DD) for the given epoch-ms instant. */
export function localDateOf(now: number): string {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** YYYY-MM-DD date string `days` days before `now`. */
export function daysAgoDate(days: number, now: number = Date.now()): string {
  const d = new Date(now);
  d.setDate(d.getDate() - days);
  return localDateOf(d.getTime());
}

/** Accumulate pi-ai usage by (date, bot, model). */
export class UsageRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  add(delta: UsageDelta): UsageRow {
    const turns = delta.turns ?? 1;
    const images = delta.images ?? 0;
    const inputTokens = delta.inputTokens ?? 0;
    const outputTokens = delta.outputTokens ?? 0;
    const cacheReadTokens = delta.cacheReadTokens ?? 0;
    const cacheWriteTokens = delta.cacheWriteTokens ?? 0;
    const costUsd = delta.costUsd ?? 0;
    this.db
      .prepare(
        `INSERT INTO usage
           (user_id, date, bot_id, model, turns, images, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, date, bot_id, model) DO UPDATE SET
           turns = turns + excluded.turns,
           images = images + excluded.images,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cost_usd = cost_usd + excluded.cost_usd`,
      )
      .run(
        this.userId,
        delta.date,
        delta.botId,
        delta.model,
        turns,
        images,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
      );
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM usage
         WHERE user_id = ? AND date = ? AND bot_id = ? AND model = ?`,
      )
      .get(this.userId, delta.date, delta.botId, delta.model);
    if (row === undefined) {
      throw new Error("usage row missing after upsert");
    }
    return toRow(row);
  }

  /** Rows on or after `fromDate` (inclusive), oldest first. */
  listSince(fromDate: string): UsageRow[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM usage
         WHERE user_id = ? AND date >= ?
         ORDER BY date ASC, bot_id ASC, model ASC`,
      )
      .all(this.userId, fromDate)
      .map(toRow);
  }
}
