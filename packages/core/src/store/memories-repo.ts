import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  MEMORY_BOT_MAX_CHARS,
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_USER_MAX_CHARS,
  type MemoryKind,
  type MemoryListResult,
  type MemoryScope,
  type MemoryView,
} from "@pibot/protocol";
import { OWNER_USER_ID } from "./constants.js";
import { inTransaction } from "./db.js";
import { readNumber, readNullableString, readString, type Row } from "./rows.js";

export type { MemoryKind, MemoryScope, MemoryView };

export type MemoryWriteCode = "memory_full" | "ambiguous" | "not_found" | "validation";

export class MemoryWriteError extends Error {
  readonly code: MemoryWriteCode;

  constructor(code: MemoryWriteCode, message: string) {
    super(message);
    this.name = "MemoryWriteError";
    this.code = code;
  }
}

export interface NewMemory {
  id?: string;
  scope: MemoryScope;
  botId?: string | null;
  text: string;
  kind?: MemoryKind;
  /** Which assistant wrote it; only kept for shared (scope "user") entries. */
  authorBotId?: string | null;
  createdAt?: number;
}

/**
 * Journals do not spend the note budget, so they are capped here instead: per scope (the shared user
 * journal, or one bot's own) the newest 200 entries, none older than 90 days. Notes are never pruned.
 * What a dropped entry recorded is still in the session transcripts that session_search reads.
 */
export const JOURNAL_KEEP_ENTRIES = 200;
export const JOURNAL_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

const SELECT_COLUMNS =
  "id, scope, bot_id, text, kind, author_bot_id, created_at, updated_at";

function parseScope(value: string): MemoryScope {
  if (value === "user" || value === "bot") return value;
  throw new Error(`unknown memory scope in database: ${value}`);
}

function parseKind(value: string): MemoryKind {
  if (value === "note" || value === "journal") return value;
  throw new Error(`unknown memory kind in database: ${value}`);
}

function toMemory(row: Row): MemoryView {
  return {
    id: readString(row, "id"),
    scope: parseScope(readString(row, "scope")),
    botId: readNullableString(row, "bot_id"),
    text: readString(row, "text"),
    createdAt: readNumber(row, "created_at"),
    updatedAt: readNumber(row, "updated_at"),
    kind: parseKind(readString(row, "kind")),
    authorBotId: readNullableString(row, "author_bot_id"),
  };
}

function normalizeText(text: string): string {
  return text.trim();
}

/**
 * Budgets count characters people can see: an emoji or any other astral symbol is one char, not two
 * UTF-16 units. Everything that measures a memory (entry cap, per-scope budget) goes through this.
 */
export function memoryChars(text: string): number {
  return Array.from(text).length;
}

function assertEntryLength(text: string): void {
  if (text === "") {
    throw new MemoryWriteError("validation", "记忆内容不能为空");
  }
  if (memoryChars(text) > MEMORY_ENTRY_MAX_CHARS) {
    throw new MemoryWriteError(
      "validation",
      `单条记忆不能超过 ${MEMORY_ENTRY_MAX_CHARS} 字，请缩短后再试`,
    );
  }
}

function assertScopeBotId(scope: MemoryScope, botId: string | null): void {
  if (scope === "user") {
    if (botId !== null) {
      throw new MemoryWriteError("validation", "关于用户的记忆不能绑定机器人");
    }
    return;
  }
  if (botId === null || botId === "") {
    throw new MemoryWriteError("validation", "助手记忆需要 botId");
  }
}

/** Long-term memories (user-shared + per-bot), scoped to the owner. */
export class MemoriesRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  /**
   * User memories plus one bot's memories. Omit `botId` to include every bot.
   */
  list(botId?: string): MemoryView[] {
    if (botId === undefined) {
      return this.db
        .prepare(
          `SELECT ${SELECT_COLUMNS} FROM memories
           WHERE user_id = ?
           ORDER BY CASE scope WHEN 'user' THEN 0 ELSE 1 END, bot_id, created_at ASC, id ASC`,
        )
        .all(this.userId)
        .map(toMemory);
    }
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM memories
         WHERE user_id = ? AND (scope = 'user' OR (scope = 'bot' AND bot_id = ?))
         ORDER BY CASE scope WHEN 'user' THEN 0 ELSE 1 END, created_at ASC, id ASC`,
      )
      .all(this.userId, botId)
      .map(toMemory);
  }

  listInScope(scope: MemoryScope, botId: string | null): MemoryView[] {
    if (scope === "user") {
      return this.db
        .prepare(
          `SELECT ${SELECT_COLUMNS} FROM memories
           WHERE user_id = ? AND scope = 'user'
           ORDER BY created_at ASC, id ASC`,
        )
        .all(this.userId)
        .map(toMemory);
    }
    if (botId === null || botId === "") {
      return [];
    }
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM memories
         WHERE user_id = ? AND scope = 'bot' AND bot_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(this.userId, botId)
      .map(toMemory);
  }

  /** Latest journal entries in one scope, newest first. */
  recentJournals(scope: MemoryScope, botId: string | null, limit: number): MemoryView[] {
    if (limit <= 0) return [];
    if (scope === "user") {
      return this.db
        .prepare(
          `SELECT ${SELECT_COLUMNS} FROM memories
           WHERE user_id = ? AND scope = 'user' AND kind = 'journal'
           ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(this.userId, limit)
        .map(toMemory);
    }
    if (botId === null || botId === "") {
      return [];
    }
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM memories
         WHERE user_id = ? AND scope = 'bot' AND bot_id = ? AND kind = 'journal'
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(this.userId, botId, limit)
      .map(toMemory);
  }

  get(id: string): MemoryView | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM memories WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toMemory(row);
  }

  usage(): MemoryListResult["usage"] {
    const botChars = Object.create(null) as Record<string, number>;
    let userChars = 0;
    for (const row of this.list()) {
      // Journals are dated history, not bounded notes: they do not spend the note budget.
      if (row.kind === "journal") continue;
      if (row.scope === "user") {
        userChars += memoryChars(row.text);
        continue;
      }
      const botId = row.botId;
      if (botId === null) continue;
      botChars[botId] = (botChars[botId] ?? 0) + memoryChars(row.text);
    }
    return {
      userChars,
      userMax: MEMORY_USER_MAX_CHARS,
      botChars,
      botMax: MEMORY_BOT_MAX_CHARS,
    };
  }

  create(input: NewMemory): MemoryView {
    const text = normalizeText(input.text);
    assertEntryLength(text);
    const botId = input.scope === "user" ? null : (input.botId ?? null);
    assertScopeBotId(input.scope, botId);
    const kind = input.kind ?? "note";
    if (kind === "note") {
      this.assertFits(input.scope, botId, memoryChars(text), 0);
    }
    // Only shared entries need a writer: a bot's own notes already belong to that bot.
    const authorBotId = input.scope === "user" ? (input.authorBotId ?? null) : null;

    const id = input.id ?? randomUUID();
    const now = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO memories
           (id, user_id, scope, bot_id, text, kind, author_bot_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, this.userId, input.scope, botId, text, kind, authorBotId, now, now);
    if (kind === "journal") this.pruneJournals(input.scope, botId, now);
    const created = this.get(id);
    if (created === undefined) {
      throw new Error(`memory not found after insert: ${id}`);
    }
    return created;
  }

  /**
   * `editedBy` is the bot rewriting the entry: a shared (user-scope) entry is then signed by it, so
   * "（X记下）" names who wrote the text now. Left out (the owner's own edit), the author stays.
   */
  update(id: string, text: string, updatedAt?: number, editedBy?: string): MemoryView | undefined {
    const existing = this.get(id);
    if (existing === undefined) return undefined;
    const next = normalizeText(text);
    assertEntryLength(next);
    if (existing.kind === "note") {
      this.assertFits(existing.scope, existing.botId, memoryChars(next), memoryChars(existing.text));
    }
    const at = updatedAt ?? Date.now();
    const author = editedBy !== undefined && existing.scope === "user" ? editedBy : (existing.authorBotId ?? null);
    this.db
      .prepare(
        `UPDATE memories SET text = ?, updated_at = ?, author_bot_id = ? WHERE user_id = ? AND id = ?`,
      )
      .run(next, at, author, this.userId, id);
    return this.get(id);
  }

  /** Drop journal entries past the cap for one scope; returns how many went. */
  pruneJournals(scope: MemoryScope, botId: string | null, now: number = Date.now()): number {
    const result = this.db
      .prepare(
        `DELETE FROM memories
         WHERE user_id = ? AND scope = ? AND bot_id IS ? AND kind = 'journal'
           AND (created_at < ? OR id NOT IN (
             SELECT id FROM memories
             WHERE user_id = ? AND scope = ? AND bot_id IS ? AND kind = 'journal'
             ORDER BY created_at DESC, id DESC LIMIT ?
           ))`,
      )
      .run(this.userId, scope, botId, now - JOURNAL_KEEP_MS, this.userId, scope, botId, JOURNAL_KEEP_ENTRIES);
    const dropped = Number(result.changes);
    if (dropped > 0) {
      const owner = scope === "user" ? "user" : `bot ${botId ?? ""}`;
      console.info(`[pibot] memory: dropped ${String(dropped)} old journal entr${dropped === 1 ? "y" : "ies"} (${owner})`);
    }
    return dropped;
  }

  /**
   * The 记忆 page saving one notebook as a whole: drop the notes it took out, add its new lines in
   * order. Ids that are gone already or belong elsewhere are skipped; anything written meanwhile
   * stays. Over budget or a bad line, nothing changes.
   */
  saveNotes(scope: MemoryScope, botId: string | null, remove: readonly string[], add: readonly string[], now = Date.now()): void {
    const owner = scope === "user" ? null : botId;
    inTransaction(this.db, () => {
      for (const id of remove) {
        const row = this.get(id);
        if (row?.kind === "note" && row.scope === scope && row.botId === owner) this.delete(id);
      }
      // One millisecond apart, so the notes list in the order the owner wrote them.
      add.forEach((text, index) => this.create({ scope, botId: owner, text, createdAt: now + index }));
    });
  }

  delete(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM memories WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(result.changes) > 0;
  }

  /**
   * Locate a unique row in a scope by `oldText`. Exact full-text match wins;
   * otherwise the substring must appear in exactly one entry.
   */
  findUniqueByOldText(scope: MemoryScope, botId: string | null, oldText: string, kind?: MemoryKind): MemoryView {
    const needle = oldText.trim();
    if (needle === "") {
      throw new MemoryWriteError("validation", "old_text 不能为空，请从现有记忆原文里复制一段唯一的子串");
    }
    const rows = this.listInScope(scope, botId).filter((row) => kind === undefined || row.kind === kind);
    const exact = rows.filter((row) => row.text === needle);
    const matches = exact.length > 0 ? exact : rows.filter((row) => row.text.includes(needle));
    if (matches.length === 0) {
      throw new MemoryWriteError(
        "not_found",
        "没有找到包含这段 old_text 的记忆。请从当前记忆原文里复制一段唯一的子串。",
      );
    }
    if (matches.length > 1) {
      throw new MemoryWriteError(
        "ambiguous",
        `有 ${String(matches.length)} 条记忆包含这段 old_text，请复制其中一条的完整原文再试。`,
      );
    }
    const found = matches[0];
    if (found === undefined) {
      throw new MemoryWriteError("not_found", "没有找到包含这段 old_text 的记忆。");
    }
    return found;
  }

  private assertFits(
    scope: MemoryScope,
    botId: string | null,
    incomingChars: number,
    replacingChars: number,
  ): void {
    const usage = this.usage();
    if (scope === "user") {
      const next = usage.userChars - replacingChars + incomingChars;
      if (next > MEMORY_USER_MAX_CHARS) {
        throw new MemoryWriteError(
          "memory_full",
          `关于你的记忆已满（${String(usage.userChars)}/${String(MEMORY_USER_MAX_CHARS)} 字）。请先删除或合并旧条目，再添加。`,
        );
      }
      return;
    }
    const key = botId ?? "";
    const current = usage.botChars[key] ?? 0;
    const next = current - replacingChars + incomingChars;
    if (next > MEMORY_BOT_MAX_CHARS) {
      throw new MemoryWriteError(
        "memory_full",
        `本助手的记忆已满（${String(current)}/${String(MEMORY_BOT_MAX_CHARS)} 字）。请先删除或合并旧条目，再添加。`,
      );
    }
  }
}
