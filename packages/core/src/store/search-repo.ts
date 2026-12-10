import type { DatabaseSync } from "node:sqlite";
import { isSilentReply, type SearchHit } from "@pibot/protocol";
import { isAskFollowUp, isBotInboundText } from "../follow-up.js";
import {
  escapeLike,
  ftsQueryFromTokens,
  highlightRanges,
  makeSnippet,
  tokenizeForSearch,
  tokensToIndexString,
} from "../memory/tokenize.js";
import { stripSteerPrefix } from "../steer.js";
import { OWNER_USER_ID } from "./constants.js";
import { readNullableString, readNumber, readString, type Row } from "./rows.js";

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;
export const PREVIEW_MAX_CHARS = 120;
/** Rows per preview page; keep scanning until the candidate's provenance is known. */
const PREVIEW_SCAN_LIMIT = 40;
export const DEFAULT_AROUND_RADIUS = 3;
export const MAX_AROUND_RADIUS = 8;

/** One indexed message with its body, for context windows and time lists. */
export interface ConversationMessageView {
  messageId: string;
  botId: string;
  roomId?: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  archived: boolean;
}

export interface SearchMessageInput {
  botId: string;
  /** group-chat id; omit for direct chats */
  roomId?: string;
  messageId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  archived?: boolean;
}

export interface SearchOptions {
  botId?: string;
  chat?: { botId: string } | { roomId: string };
  limit?: number;
  /** inclusive epoch-ms lower bound */
  from?: number;
  /** inclusive epoch-ms upper bound */
  to?: number;
}

export interface AroundOptions {
  /** messages returned on each side of the anchor (default 3, max 8) */
  radius?: number;
}

export interface RangeOptions {
  botId?: string;
  from?: number;
  to?: number;
  limit?: number;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SEARCH_LIMIT;
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(limit)));
}

function clampRadius(radius: number | undefined): number {
  if (radius === undefined || !Number.isFinite(radius)) return DEFAULT_AROUND_RADIUS;
  return Math.min(MAX_AROUND_RADIUS, Math.max(1, Math.trunc(radius)));
}

function probeFts5(db: DatabaseSync): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.pibot_fts5_probe USING fts5(x)");
    db.exec("DROP TABLE IF EXISTS temp.pibot_fts5_probe");
    return true;
  } catch {
    return false;
  }
}

function readRole(row: Row): "user" | "assistant" {
  const role = readString(row, "role");
  if (role === "user" || role === "assistant") return role;
  throw new Error(`unknown search role in database: ${role}`);
}

function toHit(row: Row, query: string): SearchHit {
  const archived = readNumber(row, "archived") !== 0;
  const body = readString(row, "body");
  const ranges = highlightRanges(body, query);
  const { snippet, highlights } = makeSnippet(body, ranges);
  const hit: SearchHit = {
    botId: readString(row, "bot_id"),
    messageId: readString(row, "message_id"),
    role: readRole(row),
    snippet,
    highlights,
    createdAt: readNumber(row, "created_at"),
    archived,
  };
  const roomId = readNullableString(row, "room_id");
  if (roomId !== null && roomId !== "") hit.roomId = roomId;
  return hit;
}

function toConversationMessage(row: Row): ConversationMessageView {
  const message: ConversationMessageView = {
    messageId: readString(row, "message_id"),
    botId: readString(row, "bot_id"),
    role: readRole(row),
    text: readString(row, "body"),
    createdAt: readNumber(row, "created_at"),
    archived: readNumber(row, "archived") !== 0,
  };
  const roomId = readNullableString(row, "room_id");
  if (roomId !== null && roomId !== "") message.roomId = roomId;
  return message;
}

function conversationScope(anchor: Row): { clause: string; value: string } {
  const roomId = readNullableString(anchor, "room_id");
  return roomId === null || roomId === ""
    ? { clause: "bot_id = ? AND room_id IS NULL", value: readString(anchor, "bot_id") }
    : { clause: "room_id = ?", value: roomId };
}

/** Sidebar text: the first non-empty line without the time stamp, at most 120 characters. */
export function previewText(body: string): string {
  const line = stripSteerPrefix(body)
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part !== "");
  const chars = Array.from(line ?? "");
  return chars.length <= PREVIEW_MAX_CHARS ? chars.join("") : `${chars.slice(0, PREVIEW_MAX_CHARS - 1).join("")}…`;
}

/**
 * Conversation search index. FTS5 when this Node SQLite build has it;
 * otherwise the same table is queried with LIKE over pre-tokenised CJK bigrams.
 */
export class SearchIndex {
  private readonly db: DatabaseSync;
  private readonly userId: string;
  readonly hasFts5: boolean;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
    this.hasFts5 = probeFts5(db);
    if (this.hasFts5) this.ensureFts();
  }

  upsert(input: SearchMessageInput): void {
    const body = input.text;
    if (input.role === "assistant" && isSilentReply(body)) {
      // A restart re-reads old transcripts too: remove markers indexed by an older build.
      this.db.prepare("DELETE FROM search_messages WHERE user_id = ? AND bot_id = ? AND message_id = ?")
        .run(this.userId, input.botId, input.messageId);
      return;
    }
    if (body.trim() === "") return;
    if (input.role !== "user" && input.role !== "assistant") return;
    const tokens = tokensToIndexString(tokenizeForSearch(body));
    const archived = input.archived === true ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO search_messages
           (user_id, bot_id, message_id, role, body, tokens, created_at, archived, room_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, bot_id, message_id) DO UPDATE SET
           role = excluded.role,
           body = excluded.body,
           tokens = excluded.tokens,
           created_at = excluded.created_at,
           archived = excluded.archived,
           room_id = excluded.room_id
         WHERE search_messages.body IS NOT excluded.body
            OR search_messages.tokens IS NOT excluded.tokens
            OR search_messages.role IS NOT excluded.role
            OR search_messages.created_at IS NOT excluded.created_at
            OR search_messages.archived IS NOT excluded.archived
            OR search_messages.room_id IS NOT excluded.room_id`,
      )
      .run(
        this.userId,
        input.botId,
        input.messageId,
        input.role,
        body,
        tokens,
        input.createdAt,
        archived,
        input.roomId === undefined || input.roomId === "" ? null : input.roomId,
      );
  }

  /** After "新对话": everything indexed so far for the bot now belongs to an archived conversation. */
  markBotArchived(botId: string): number {
    const result = this.db
      .prepare("UPDATE search_messages SET archived = 1 WHERE user_id = ? AND bot_id = ? AND room_id IS NULL AND archived = 0")
      .run(this.userId, botId);
    return Number(result.changes);
  }

  /** After a room reset/delete: current transcript hits become archived. */
  markRoomArchived(roomId: string): number {
    const result = this.db
      .prepare("UPDATE search_messages SET archived = 1 WHERE user_id = ? AND room_id = ? AND archived = 0")
      .run(this.userId, roomId);
    return Number(result.changes);
  }

  search(query: string, options: SearchOptions = {}): SearchHit[] {
    const trimmed = query.trim();
    if (trimmed === "") return [];
    const limit = clampLimit(options.limit);
    const scoped = { ...options, limit };
    const tokens = tokenizeForSearch(trimmed);
    // Emoji and other symbol-only queries produce no tokens; search the raw text instead of
    // returning nothing, which is also what recall_memory does.
    if (tokens.length === 0) {
      return this.searchLike([trimmed], scoped, "AND", "body").map((row) => toHit(row, trimmed));
    }
    // strict first (every token, ASCII prefixes), then loosen so paraphrases still recall
    let rows = this.hasFts5 ? this.searchFts(tokens, scoped, "AND") : this.searchLike(tokens, scoped, "AND");
    if (rows.length === 0) rows = this.searchLike([trimmed], scoped, "AND", "body");
    if (rows.length === 0 && tokens.length > 1) {
      rows = this.hasFts5 ? this.searchFts(tokens, scoped, "OR") : this.searchLike(tokens, scoped, "OR");
    }
    return rows.map((row) => toHit(row, trimmed));
  }

  /** Last owner-facing message of one direct chat or room, as sidebar text. */
  preview(scope: { botId: string } | { roomId: string }): { text: string; at: number } | undefined {
    const [clause, value] = "roomId" in scope ? ["room_id = ?", scope.roomId] : ["bot_id = ? AND room_id IS NULL", scope.botId];
    let candidate: Row | undefined;
    let cursor: { at: number; rowid: number } | undefined;
    while (true) {
      const rows = this.db.prepare(
        `SELECT rowid, role, body, created_at FROM search_messages
         WHERE ${clause} AND user_id = ? AND archived = 0
           ${cursor === undefined ? "" : "AND (created_at < ? OR (created_at = ? AND rowid < ?))"}
         ORDER BY created_at DESC, rowid DESC LIMIT ${PREVIEW_SCAN_LIMIT}`,
      ).all(value, this.userId, ...(cursor === undefined ? [] : [cursor.at, cursor.at, cursor.rowid]));
      for (const row of rows) {
        if (readRole(row) === "assistant") {
          candidate ??= row;
        } else {
          const body = readString(row, "body");
          if (isBotInboundText(body) || isAskFollowUp(body)) {
            candidate = undefined;
          } else {
            candidate ??= row;
            return { text: previewText(readString(candidate, "body")), at: readNumber(candidate, "created_at") };
          }
        }
      }
      if (rows.length < PREVIEW_SCAN_LIMIT) {
        return candidate === undefined ? undefined : { text: previewText(readString(candidate, "body")), at: readNumber(candidate, "created_at") };
      }
      const last = rows[rows.length - 1];
      if (last === undefined) return undefined;
      cursor = { at: readNumber(last, "created_at"), rowid: readNumber(last, "rowid") };
    }
  }

  /** The anchor message plus `radius` indexed messages on each side, in order. */
  around(messageId: string, options: AroundOptions = {}): ConversationMessageView[] {
    const anchor = this.anchor(messageId);
    if (anchor === undefined) return [];

    const radius = clampRadius(options.radius);
    const anchorCreatedAt = readNumber(anchor, "created_at");
    const anchorRowid = readNumber(anchor, "rowid");
    const scoped = conversationScope(anchor);

    const before = this.precedingRows(anchor, radius);
    const after = this.db
      .prepare(
        `SELECT rowid, bot_id, message_id, role, body, created_at, archived, room_id
         FROM search_messages
         WHERE user_id = ? AND ${scoped.clause}
           AND (created_at > ? OR (created_at = ? AND rowid > ?))
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(this.userId, scoped.value, anchorCreatedAt, anchorCreatedAt, anchorRowid, radius);

    return [...before, anchor, ...after].map(toConversationMessage);
  }

  /** Previous messages in the anchor's conversation; undefined when the anchor is missing. */
  before(messageId: string, limit?: number): ConversationMessageView[] | undefined {
    const anchor = this.anchor(messageId);
    if (anchor === undefined) return undefined;
    return this.precedingRows(anchor, clampLimit(limit)).map(toConversationMessage);
  }

  private anchor(messageId: string): Row | undefined {
    return this.db
      .prepare(
        `SELECT rowid, bot_id, message_id, role, body, created_at, archived, room_id
         FROM search_messages WHERE user_id = ? AND message_id = ?
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(this.userId, messageId);
  }

  private precedingRows(anchor: Row, limit: number): Row[] {
    const scoped = conversationScope(anchor);
    const createdAt = readNumber(anchor, "created_at");
    return this.db
      .prepare(
        `SELECT rowid, bot_id, message_id, role, body, created_at, archived, room_id
         FROM search_messages
         WHERE user_id = ? AND ${scoped.clause}
           AND (created_at < ? OR (created_at = ? AND rowid < ?))
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(this.userId, scoped.value, createdAt, createdAt, readNumber(anchor, "rowid"), limit)
      .reverse();
  }

  /** Messages inside an inclusive time range, oldest first (most recent window when capped). */
  range(options: RangeOptions): ConversationMessageView[] {
    if (options.from === undefined && options.to === undefined) return [];
    const clauses: string[] = ["user_id = ?"];
    const values: Array<string | number> = [this.userId];
    if (options.botId !== undefined && options.botId !== "") {
      clauses.push("bot_id = ?");
      values.push(options.botId);
    }
    if (options.from !== undefined) {
      clauses.push("created_at >= ?");
      values.push(options.from);
    }
    if (options.to !== undefined) {
      clauses.push("created_at <= ?");
      values.push(options.to);
    }
    values.push(clampLimit(options.limit));
    return this.db
      .prepare(
        `SELECT rowid, bot_id, message_id, role, body, created_at, archived, room_id
         FROM search_messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...values)
      .reverse()
      .map(toConversationMessage);
  }

  private ensureFts(): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        tokens,
        content='search_messages',
        content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS search_messages_ai AFTER INSERT ON search_messages BEGIN
        INSERT INTO search_fts(rowid, tokens) VALUES (new.rowid, new.tokens);
      END;
      CREATE TRIGGER IF NOT EXISTS search_messages_ad AFTER DELETE ON search_messages BEGIN
        INSERT INTO search_fts(search_fts, rowid, tokens) VALUES ('delete', old.rowid, old.tokens);
      END;
      CREATE TRIGGER IF NOT EXISTS search_messages_au AFTER UPDATE ON search_messages BEGIN
        INSERT INTO search_fts(search_fts, rowid, tokens) VALUES ('delete', old.rowid, old.tokens);
        INSERT INTO search_fts(rowid, tokens) VALUES (new.rowid, new.tokens);
      END;
    `);
    this.backfillFtsIfNeeded();
  }

  private backfillFtsIfNeeded(): void {
    // An external-content FTS table reads unfiltered rows from search_messages, even when
    // its index is empty. The docsize table counts the rows actually indexed by FTS5.
    const ftsCount = this.db.prepare("SELECT COUNT(*) AS count FROM search_fts_docsize").get();
    const tableCount = this.db.prepare("SELECT COUNT(*) AS count FROM search_messages").get();
    const indexed = ftsCount === undefined ? 0 : Number(ftsCount["count"]);
    const total = tableCount === undefined ? 0 : Number(tableCount["count"]);
    if (indexed === total) return;
    this.db.exec("INSERT INTO search_fts(search_fts) VALUES ('rebuild')");
  }

  private searchFts(
    tokens: readonly string[],
    options: SearchOptions & { limit: number },
    op: "AND" | "OR",
  ): Row[] {
    const clauses: string[] = ["m.user_id = ?", "search_fts MATCH ?"];
    const values: Array<string | number> = [this.userId, ftsQueryFromTokens(tokens, { op, prefix: true })];
    if (options.botId !== undefined) {
      clauses.push("m.bot_id = ?");
      values.push(options.botId);
    }
    if (options.chat !== undefined) {
      if ("roomId" in options.chat) {
        clauses.push("m.room_id = ?");
        values.push(options.chat.roomId);
      } else {
        clauses.push("m.bot_id = ? AND m.room_id IS NULL");
        values.push(options.chat.botId);
      }
    }
    if (options.from !== undefined) {
      clauses.push("m.created_at >= ?");
      values.push(options.from);
    }
    if (options.to !== undefined) {
      clauses.push("m.created_at <= ?");
      values.push(options.to);
    }
    values.push(options.limit);
    // CROSS JOIN is a join-order hint, not a different join: with a plain JOIN SQLite starts from
    // search_messages (user_id index) and evaluates MATCH once per row, which took 4.9 s for a
    // strict query on 20k messages (10.5 s loose) instead of 0.4 ms / 9 ms with FTS5 driving.
    return this.db
      .prepare(
        `SELECT m.bot_id, m.message_id, m.role, m.body, m.created_at, m.archived, m.room_id
         FROM search_fts AS f
         CROSS JOIN search_messages AS m ON m.rowid = f.rowid
         WHERE ${clauses.join(" AND ")}
         ORDER BY bm25(search_fts) ASC, m.created_at DESC, m.message_id DESC
         LIMIT ?`,
      )
      .all(...values);
  }

  private searchLike(
    tokens: readonly string[],
    options: SearchOptions & { limit: number },
    op: "AND" | "OR",
    column: "tokens" | "body" = "tokens",
  ): Row[] {
    // body: raw substring, covers single CJK characters the tokeniser drops.
    // Each clause is parenthesised: `ESCAPE '\' + x` would otherwise parse the arithmetic as
    // part of the ESCAPE operand and every score would come out 0.
    const patterns = tokens.map((token) => `%${escapeLike(token)}%`);
    const tokenClauses = patterns.map(() => `(${column} LIKE ? ESCAPE '\\')`);
    // Same relevance idea as bm25 on the FTS5 path: more matched tokens first, then recency.
    // Without it the OR fallback returned the newest rows and buried older exact matches.
    const matchedTokens = tokenClauses.join(" + ");
    const clauses: string[] = ["user_id = ?"];
    const filters: Array<string | number> = [this.userId];
    if (options.botId !== undefined) {
      clauses.push("bot_id = ?");
      filters.push(options.botId);
    }
    if (options.chat !== undefined) {
      if ("roomId" in options.chat) {
        clauses.push("room_id = ?");
        filters.push(options.chat.roomId);
      } else {
        clauses.push("bot_id = ? AND room_id IS NULL");
        filters.push(options.chat.botId);
      }
    }
    if (options.from !== undefined) {
      clauses.push("created_at >= ?");
      filters.push(options.from);
    }
    if (options.to !== undefined) {
      clauses.push("created_at <= ?");
      filters.push(options.to);
    }
    clauses.push(`(${tokenClauses.join(` ${op} `)})`);
    // SQL order is SELECT (score) → WHERE (filters, then the same patterns again) → LIMIT.
    return this.db
      .prepare(
        `SELECT bot_id, message_id, role, body, created_at, archived, room_id,
                (${matchedTokens}) AS matched_tokens
         FROM search_messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY matched_tokens DESC, created_at DESC, message_id DESC
         LIMIT ?`,
      )
      .all(...patterns, ...filters, ...patterns, options.limit);
  }
}
