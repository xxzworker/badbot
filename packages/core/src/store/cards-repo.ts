import type { DatabaseSync } from "node:sqlite";
import { readNullableNumber, readNullableString, readNumber, readString, type Row } from "./rows.js";

/**
 * Cards that end the bot's turn and wait for the owner: an ask_user question or a request_secret
 * input. "skipped": the owner wrote something else first (ask) or the chat was reset.
 */
export type CardStatus = "open" | "answered" | "skipped" | "provided" | "cancelled";

interface CardBase {
  id: string;
  botId: string;
  /** The group whose turn raised the card; absent for the bot's own chat. */
  roomId?: string;
  status: CardStatus;
  /** The owner's choice on an answered ask. */
  answer?: string;
  createdAt: number;
  resolvedAt?: number;
}

export type StoredCard =
  | (CardBase & { kind: "ask"; question: string; options: string[] })
  | (CardBase & { kind: "secret"; keyName: string; reason?: string; site?: string });

export type NewCard =
  | { kind: "ask"; id: string; botId: string; roomId?: string; question: string; options: string[]; createdAt: number }
  | { kind: "secret"; id: string; botId: string; roomId?: string; keyName: string; reason?: string; site?: string; createdAt: number };

const SELECT_COLUMNS = "id, kind, bot_id, room_id, payload_json, status, answer, created_at, resolved_at";

function parseStatus(value: string): CardStatus {
  switch (value) {
    case "open":
    case "answered":
    case "skipped":
    case "provided":
    case "cancelled":
      return value;
    default:
      throw new Error(`unknown card status in database: ${value}`);
  }
}

function payloadOf(row: Row): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readString(row, "payload_json"));
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function toCard(row: Row): StoredCard {
  const roomId = readNullableString(row, "room_id");
  const answer = readNullableString(row, "answer");
  const resolvedAt = readNullableNumber(row, "resolved_at");
  const base: CardBase = {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    ...(roomId !== null ? { roomId } : {}),
    status: parseStatus(readString(row, "status")),
    ...(answer !== null ? { answer } : {}),
    createdAt: readNumber(row, "created_at"),
    ...(resolvedAt !== null ? { resolvedAt } : {}),
  };
  const payload = payloadOf(row);
  if (readString(row, "kind") === "ask") {
    const options = Array.isArray(payload["options"])
      ? payload["options"].filter((item): item is string => typeof item === "string")
      : [];
    return { ...base, kind: "ask", question: optionalString(payload, "question") ?? "", options };
  }
  const reason = optionalString(payload, "reason");
  const site = optionalString(payload, "site");
  return {
    ...base,
    kind: "secret",
    keyName: optionalString(payload, "keyName") ?? "",
    ...(reason !== undefined ? { reason } : {}),
    ...(site !== undefined ? { site } : {}),
  };
}

/** Owner cards (ask_user, request_secret), scoped to one user. */
export class CardsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = "local") {
    this.db = db;
    this.userId = userId;
  }

  create(card: NewCard): StoredCard {
    const payload =
      card.kind === "ask"
        ? { question: card.question, options: card.options }
        : {
            keyName: card.keyName,
            ...(card.reason !== undefined ? { reason: card.reason } : {}),
            ...(card.site !== undefined ? { site: card.site } : {}),
          };
    this.db
      .prepare(
        `INSERT INTO owner_cards (id, user_id, kind, bot_id, room_id, payload_json, status, answer, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`,
      )
      .run(card.id, this.userId, card.kind, card.botId, card.roomId ?? null, JSON.stringify(payload), card.createdAt);
    const stored = this.get(card.id);
    if (stored === undefined) throw new Error(`card not found after insert: ${card.id}`);
    return stored;
  }

  get(id: string): StoredCard | undefined {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM owner_cards WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toCard(row);
  }

  /** Open cards, oldest first. */
  listOpen(): StoredCard[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM owner_cards WHERE user_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC`,
      )
      .all(this.userId)
      .map(toCard);
  }

  /** Close an open card, once. False when it was already closed or never existed. */
  settle(id: string, status: Exclude<CardStatus, "open">, answer?: string, resolvedAt = Date.now()): boolean {
    const result = this.db
      .prepare(
        `UPDATE owner_cards SET status = ?, answer = ?, resolved_at = ?
         WHERE user_id = ? AND id = ? AND status = 'open'`,
      )
      .run(status, answer ?? null, resolvedAt, this.userId, id);
    return Number(result.changes) > 0;
  }
}
