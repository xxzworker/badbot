import type { DatabaseSync } from "node:sqlite";
import type { Attachment } from "@pibot/protocol";
import { readNullableString, readNumber, readString, type Row } from "./rows.js";
import { inTransaction } from "./db.js";

export type InboxStatus = "queued" | "sending" | "running" | "done" | "failed" | "interrupted";

/** Only direct user messages are persisted; timers and job reports are already durable. */
export type InboxKind = "user";

export interface InboxMessage {
  id: string;
  botId: string;
  kind: InboxKind;
  text: string;
  attachments: Attachment[] | null;
  clientId: string | null;
  /** "human" | "telegram" | ...; kept as text so a new channel needs no migration. */
  origin: string | null;
  status: InboxStatus;
  createdAt: number;
  updatedAt: number;
}

export interface NewInboxMessage {
  id: string;
  botId: string;
  text: string;
  attachments?: Attachment[];
  clientId?: string | null;
  origin?: string | null;
  /** defaults to "queued" */
  status?: InboxStatus;
  createdAt?: number;
}

const SELECT_COLUMNS =
  "id, bot_id, kind, text, attachments_json, client_id, origin, status, created_at, updated_at";

/** Oldest first: rowid preserves insertion order when timestamps tie. */
const ORDER_OLDEST_FIRST = "ORDER BY created_at ASC, rowid ASC";

function parseStatus(value: string): InboxStatus {
  switch (value) {
    case "queued":
    case "sending":
    case "running":
    case "done":
    case "failed":
    case "interrupted":
      return value;
    default:
      throw new Error(`unknown inbox status in database: ${value}`);
  }
}

function parseAttachments(raw: string | null): Attachment[] | null {
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as Attachment[]) : null;
}

function serializeAttachments(attachments: Attachment[] | undefined): string | null {
  if (attachments === undefined || attachments.length === 0) return null;
  return JSON.stringify(attachments);
}

function toInboxMessage(row: Row): InboxMessage {
  return {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    kind: "user",
    text: readString(row, "text"),
    attachments: parseAttachments(readNullableString(row, "attachments_json")),
    clientId: readNullableString(row, "client_id"),
    origin: readNullableString(row, "origin"),
    status: parseStatus(readString(row, "status")),
    createdAt: readNumber(row, "created_at"),
    updatedAt: readNumber(row, "updated_at"),
  };
}

/**
 * Durable inbox for user messages (M1.9).
 *
 * Every inbound user message is written here before it is handed to pi, so a
 * crash cannot silently drop a queued message and a turn killed mid-flight can
 * be reported to the owner on the next start. The row is the bookkeeping copy
 * only: the transcript itself stays in pi's JSONL session file.
 */
export class InboxRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = "owner") {
    this.db = db;
    this.userId = userId;
  }

  create(input: NewInboxMessage): InboxMessage {
    const existing = this.db
      .prepare("SELECT 1 AS present FROM inbox WHERE user_id = ? AND id = ?")
      .get(this.userId, input.id);
    if (existing !== undefined) {
      throw new Error(`inbox message already exists: ${input.id}`);
    }

    const createdAt = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO inbox
           (id, user_id, bot_id, kind, text, attachments_json, client_id, origin,
            status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        this.userId,
        input.botId,
        "user",
        input.text,
        serializeAttachments(input.attachments),
        input.clientId ?? null,
        input.origin ?? null,
        input.status ?? "queued",
        createdAt,
        createdAt,
      );

    const message = this.get(input.id);
    if (message === undefined) {
      throw new Error(`inbox message not found after insert: ${input.id}`);
    }
    return message;
  }

  /** A receipt and its recoverable work are committed together, before calling the model.
   * Receipts outlive settled inbox pruning so old webhook retries cannot repeat an instruction.
   */
  claimChannelMessage(input: NewInboxMessage & { channelMessageId: string }): InboxMessage | undefined {
    return inTransaction(this.db, () => {
      if (!this.claimReceipt(input.channelMessageId)) return undefined;
      return this.create(input);
    });
  }

  claimReceipt(channelMessageId: string): boolean {
    const claim = this.db
      .prepare("INSERT OR IGNORE INTO channel_inbound_receipts (user_id, message_id) VALUES (?, ?)")
      .run(this.userId, channelMessageId);
    return Number(claim.changes) !== 0;
  }

  get(id: string): InboxMessage | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM inbox WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toInboxMessage(row);
  }

  listByBot(botId: string): InboxMessage[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM inbox
         WHERE user_id = ? AND bot_id = ?
         ${ORDER_OLDEST_FIRST}`,
      )
      .all(this.userId, botId)
      .map(toInboxMessage);
  }

  listByStatus(botId: string, status: InboxStatus): InboxMessage[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM inbox
         WHERE user_id = ? AND bot_id = ? AND status = ?
         ${ORDER_OLDEST_FIRST}`,
      )
      .all(this.userId, botId, status)
      .map(toInboxMessage);
  }

  /** Messages still owed a reply, in arrival order (the restart replay queue). */
  listQueued(botId: string): InboxMessage[] {
    return this.listByStatus(botId, "queued");
  }

  /** Rows which have not yet been durably settled; used by session eviction. */
  listPending(botId: string): InboxMessage[] {
    return this.listByBot(botId).filter(
      (message) => message.status === "queued" || message.status === "sending" || message.status === "running",
    );
  }

  countByStatus(status: InboxStatus): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM inbox WHERE user_id = ? AND status = ?")
      .get(this.userId, status);
    return row === undefined ? 0 : readNumber(row as Row, "count");
  }

  /** Bots that have at least one row in the given status, oldest activity first. */
  botsWithStatus(status: InboxStatus): string[] {
    return this.db
      .prepare(
        `SELECT bot_id, MIN(created_at) AS first_at, MIN(rowid) AS first_rowid FROM inbox
         WHERE user_id = ? AND status = ?
         GROUP BY bot_id
         ORDER BY first_at ASC, first_rowid ASC`,
      )
      .all(this.userId, status)
      .map((row) => readString(row, "bot_id"));
  }

  setStatus(id: string, status: InboxStatus, updatedAt = Date.now()): boolean {
    const result = this.db
      .prepare("UPDATE inbox SET status = ?, updated_at = ? WHERE user_id = ? AND id = ?")
      .run(status, updatedAt, this.userId, id);
    return Number(result.changes) > 0;
  }

  /**
   * A fresh process cannot know what happened to a turn the previous process
   * owned, so every "running" row becomes "interrupted" exactly once. Returns
   * the bots that need a visible restart notice.
   */
  interruptRunning(updatedAt = Date.now()): string[] {
    const bots = this.botsWithStatus("running");
    if (bots.length === 0) return [];
    this.db
      .prepare("UPDATE inbox SET status = ?, updated_at = ? WHERE user_id = ? AND status = ?")
      .run("interrupted", updatedAt, this.userId, "running");
    return bots;
  }

  /** Closes the rows of a settled turn. Returns the number of rows changed. */
  settleRunning(botId: string, status: "done" | "failed", updatedAt = Date.now()): number {
    const result = this.db
      .prepare(
        `UPDATE inbox SET status = ?, updated_at = ?
         WHERE user_id = ? AND bot_id = ? AND status = ?`,
      )
      .run(status, updatedAt, this.userId, botId, "running");
    return Number(result.changes);
  }

  /** Retention: drop settled rows created before `before`. Queued rows are never pruned. */
  pruneSettled(before: number): number {
    const result = this.db
      .prepare(
        `DELETE FROM inbox
         WHERE user_id = ? AND created_at < ?
           AND status IN ('done', 'failed', 'interrupted')`,
      )
      .run(this.userId, before);
    return Number(result.changes);
  }
}
