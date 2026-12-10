import type { DatabaseSync } from "node:sqlite";
import { REACTION_EMOJIS, type ChatMessage, type MessageReaction } from "@pibot/protocol";
import { readString, type Row } from "./rows.js";

/** Where the message lives: one of the two ids must be set. */
export interface ReactionScope {
  botId?: string | undefined;
  roomId?: string | undefined;
}

export interface ReactionTarget extends ReactionScope {
  messageId: string;
}

/** The `user_id` a bot's own reactions are stored under; `mine` stays owner-only. */
export function botReactionUserId(botId: string): string {
  return `bot:${botId}`;
}

/**
 * Owner reactions on bot messages, and bot reactions on the messages they answer. Rows live next to the conversation they belong to
 * (`bot_id` for a direct chat, `room_id` for a group); the message id comes from the
 * transcript (pi entry id) or the room message row, both of which are stable.
 */
export class ReactionsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = "local") {
    this.db = db;
    this.userId = userId;
  }

  /** Add or remove the owner's reaction; returns the message's reactions afterwards. */
  toggle(target: ReactionTarget, emoji: string, now = Date.now()): MessageReaction[] {
    const scope = scopeOf(target);
    const existing = this.db
      .prepare(
        `SELECT 1 FROM message_reactions
         WHERE user_id = ? AND message_id = ? AND emoji = ? AND ${scope.sql}`,
      )
      .get(this.userId, target.messageId, emoji, ...scope.params);
    if (existing === undefined) {
      this.db
        .prepare(
          `INSERT INTO message_reactions (user_id, bot_id, room_id, message_id, emoji, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(this.userId, target.botId ?? null, target.roomId ?? null, target.messageId, emoji, now);
    } else {
      this.db
        .prepare(
          `DELETE FROM message_reactions
           WHERE user_id = ? AND message_id = ? AND emoji = ? AND ${scope.sql}`,
        )
        .run(this.userId, target.messageId, emoji, ...scope.params);
    }
    return this.list(target, [target.messageId]).get(target.messageId) ?? [];
  }

  /** Add a reaction for another user id (a bot); the same emoji twice is a no-op, not a toggle. */
  add(target: ReactionTarget, emoji: string, userId: string, now = Date.now()): MessageReaction[] {
    scopeOf(target);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO message_reactions (user_id, bot_id, room_id, message_id, emoji, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, target.botId ?? null, target.roomId ?? null, target.messageId, emoji, now);
    return this.list(target, [target.messageId]).get(target.messageId) ?? [];
  }

  /** Reactions of the given messages in one conversation, keyed by message id. */
  list(scope: ReactionScope, messageIds: readonly string[]): Map<string, MessageReaction[]> {
    const filtered = scopeOf(scope);
    const result = new Map<string, MessageReaction[]>();
    // SQLite takes at most 999 bound parameters; history pages are smaller, but keep a margin.
    for (let index = 0; index < messageIds.length; index += 400) {
      const chunk = messageIds.slice(index, index + 400);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT message_id, emoji, user_id FROM message_reactions
           WHERE message_id IN (${placeholders}) AND ${filtered.sql}`,
        )
        .all(...chunk, ...filtered.params) as Row[];
      const counts = new Map<string, Map<string, { count: number; mine: boolean }>>();
      for (const row of rows) {
        const messageId = readString(row, "message_id");
        const emoji = readString(row, "emoji");
        const byEmoji = counts.get(messageId) ?? new Map<string, { count: number; mine: boolean }>();
        const entry = byEmoji.get(emoji) ?? { count: 0, mine: false };
        entry.count += 1;
        entry.mine = entry.mine || readString(row, "user_id") === this.userId;
        byEmoji.set(emoji, entry);
        counts.set(messageId, byEmoji);
      }
      for (const [messageId, byEmoji] of counts) {
        result.set(
          messageId,
          [...byEmoji.entries()]
            .sort(([a], [b]) => emojiRank(a) - emojiRank(b))
            .map(([emoji, entry]) => ({ emoji, count: entry.count, mine: entry.mine })),
        );
      }
    }
    return result;
  }

  /** Copy messages with `reactions` filled in; messages without any are returned as-is. */
  attach(messages: readonly ChatMessage[], scope: ReactionScope): ChatMessage[] {
    if (messages.length === 0) return [...messages];
    const found = this.list(
      scope,
      messages.map((message) => message.id),
    );
    if (found.size === 0) return [...messages];
    return messages.map((message) => {
      const reactions = found.get(message.id);
      return reactions === undefined ? message : { ...message, reactions };
    });
  }
}

function scopeOf(scope: ReactionScope): { sql: string; params: string[] } {
  if (scope.botId !== undefined && scope.roomId !== undefined) {
    throw new TypeError("a reaction belongs to a bot chat or a room, not both");
  }
  if (scope.botId !== undefined) {
    return { sql: "bot_id = ? AND room_id IS NULL", params: [scope.botId] };
  }
  if (scope.roomId !== undefined) {
    return { sql: "room_id = ? AND bot_id IS NULL", params: [scope.roomId] };
  }
  throw new TypeError("a reaction needs a botId or a roomId");
}

function emojiRank(emoji: string): number {
  const index = (REACTION_EMOJIS as readonly string[]).indexOf(emoji);
  return index === -1 ? REACTION_EMOJIS.length : index;
}
