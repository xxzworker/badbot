import type { DatabaseSync } from "node:sqlite";
import { parseDays } from "../timers/days.js";
import type { Timer, TimerStatus, TimerStore } from "../timers/types.js";
import {
  readNullableNumber,
  readNullableString,
  readNumber,
  readString,
  type Row,
} from "./rows.js";

const SELECT_COLUMNS =
  "id, bot_id, due_at, note, created_at, status, attempts, repeat_ms, max_runs, runs, days, paused, last_fired_at, last_error, last_error_at, name, last_result, calendar_anchor_at";

function parseStoredDays(raw: string | null): number[] | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = parseDays(raw);
  return parsed.ok ? parsed.days : undefined;
}

const ORDER_BY = "ORDER BY due_at ASC, created_at ASC, id ASC";

function parseTimerStatus(value: string): TimerStatus {
  switch (value) {
    case "pending":
    case "fired":
    case "cancelled":
    case "failed":
      return value;
    default:
      throw new Error(`unknown timer status in database: ${value}`);
  }
}

function toTimer(row: Row): Timer {
  const repeatMs = readNullableNumber(row, "repeat_ms");
  const maxRuns = readNullableNumber(row, "max_runs");
  const days = parseStoredDays(readNullableString(row, "days"));
  const paused = readNullableNumber(row, "paused");
  const timer: Timer = {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    dueAt: readNumber(row, "due_at"),
    note: readString(row, "note"),
    createdAt: readNumber(row, "created_at"),
    status: parseTimerStatus(readString(row, "status")),
    attempts: readNumber(row, "attempts"),
    runs: readNumber(row, "runs"),
  };
  const calendarAnchorAt = readNullableNumber(row, "calendar_anchor_at");
  if (calendarAnchorAt !== null) timer.calendarAnchorAt = calendarAnchorAt;
  if (repeatMs !== null) {
    timer.repeatMs = repeatMs;
  }
  if (maxRuns !== null) {
    timer.maxRuns = maxRuns;
  }
  if (days !== undefined) {
    timer.days = days;
  }
  if (paused === 1) {
    timer.paused = true;
  }
  const lastFiredAt = readNullableNumber(row, "last_fired_at");
  if (lastFiredAt !== null) {
    timer.lastFiredAt = lastFiredAt;
  }
  const lastError = readNullableString(row, "last_error");
  if (lastError !== null && lastError !== "") {
    timer.lastError = lastError;
  }
  const lastErrorAt = readNullableNumber(row, "last_error_at");
  if (lastErrorAt !== null) {
    timer.lastErrorAt = lastErrorAt;
  }
  const name = readNullableString(row, "name");
  if (name !== null && name !== "") {
    timer.name = name;
  }
  const lastResult = readNullableString(row, "last_result");
  if (lastResult !== null && lastResult !== "") {
    timer.lastResult = lastResult;
  }
  return timer;
}

/**
 * SQLite-backed TimerStore. Every query is scoped to one user_id; the user is
 * fixed at construction so callers cannot accidentally cross tenants.
 */
export class SqliteTimerStore implements TimerStore {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = "local") {
    this.db = db;
    this.userId = userId;
  }

  async insert(timer: Timer): Promise<void> {
    const existing = this.db
      .prepare("SELECT 1 AS present FROM timers WHERE user_id = ? AND id = ?")
      .get(this.userId, timer.id);
    if (existing !== undefined) {
      throw new Error(`timer already exists: ${timer.id}`);
    }
    this.db
      .prepare(
        `INSERT INTO timers
           (id, user_id, bot_id, due_at, note, created_at, status, attempts, repeat_ms, max_runs, runs, days, paused, last_fired_at, last_error, last_error_at, name, last_result, calendar_anchor_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        timer.id,
        this.userId,
        timer.botId,
        timer.dueAt,
        timer.note,
        timer.createdAt,
        timer.status,
        timer.attempts,
        timer.repeatMs ?? null,
        timer.maxRuns ?? null,
        timer.runs,
        timer.days !== undefined ? timer.days.join(",") : null,
        timer.paused === true ? 1 : 0,
        timer.lastFiredAt ?? null,
        timer.lastError ?? null,
        timer.lastErrorAt ?? null,
        timer.name ?? null,
        timer.lastResult ?? null,
        timer.calendarAnchorAt ?? null,
      );
  }

  async get(id: string): Promise<Timer | undefined> {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM timers WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toTimer(row);
  }

  async listPendingDue(now: number): Promise<Timer[]> {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM timers
         WHERE user_id = ? AND status = ? AND due_at <= ?
         ${ORDER_BY}`,
      )
      .all(this.userId, "pending", now)
      .map(toTimer);
  }

  async listByBot(botId: string): Promise<Timer[]> {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM timers
         WHERE user_id = ? AND bot_id = ?
         ${ORDER_BY}`,
      )
      .all(this.userId, botId)
      .map(toTimer);
  }

  async listAllPending(): Promise<Timer[]> {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM timers
         WHERE user_id = ? AND status = ?
         ${ORDER_BY}`,
      )
      .all(this.userId, "pending")
      .map(toTimer);
  }

  async update(timer: Timer): Promise<void> {
    const result = this.db
      .prepare(
        `UPDATE timers SET
           bot_id = ?, due_at = ?, note = ?, created_at = ?, status = ?,
           attempts = ?, repeat_ms = ?, max_runs = ?, runs = ?, days = ?, paused = ?, last_fired_at = ?,
           last_error = ?, last_error_at = ?, name = ?, last_result = ?, calendar_anchor_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .run(
        timer.botId,
        timer.dueAt,
        timer.note,
        timer.createdAt,
        timer.status,
        timer.attempts,
        timer.repeatMs ?? null,
        timer.maxRuns ?? null,
        timer.runs,
        timer.days !== undefined ? timer.days.join(",") : null,
        timer.paused === true ? 1 : 0,
        timer.lastFiredAt ?? null,
        timer.lastError ?? null,
        timer.lastErrorAt ?? null,
        timer.name ?? null,
        timer.lastResult ?? null,
        timer.calendarAnchorAt ?? null,
        this.userId,
        timer.id,
      );
    if (Number(result.changes) === 0) {
      throw new Error(`timer not found: ${timer.id}`);
    }
  }

  async delete(id: string): Promise<void> {
    this.db
      .prepare("DELETE FROM timers WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
  }
}
