import { parseAttachment } from "../events.js";
import { messagesBefore } from "../history-page.js";
import type { HistoryBefore } from "@pibot/protocol";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  type Attachment,
  type BotId,
  type ChatMessage,
  type RoomConfigView,
  type RoomId,
  type ToolCallView,
  type ToolClass,
} from "@pibot/protocol";
import { OWNER_USER_ID } from "./constants.js";
import { readNumber, readNullableNumber, readNullableString, readString, type Row } from "./rows.js";

export interface NewRoom {
  id: RoomId;
  name: string;
  avatar?: string | null;
  memberIds: BotId[];
  adminId: BotId;
  topic?: string;
  createdAt?: number;
  updatedAt?: number;
}

export type RoomPatch = Partial<Omit<NewRoom, "id">>;

export type RoomMessageRole = ChatMessage["role"];

export interface NewRoomMessage {
  id: string;
  roomId: RoomId;
  /** Empty string for the human and for room notices. */
  authorBotId: BotId | "";
  role: RoomMessageRole;
  text: string;
  attachments?: Attachment[];
  clientId?: string;
  createdAt?: number;
}

export interface RoomMessage {
  id: string;
  roomId: RoomId;
  authorBotId: string;
  role: RoomMessageRole;
  text: string;
  attachments: Attachment[] | undefined;
  clientId?: string;
  createdAt: number;
}

export interface RoomHistoryQuery {
  before?: HistoryBefore;
  /** Default 50, clamped to 1..200. */
  limit?: number;
}

export interface RoomHistoryPage {
  messages: ChatMessage[];
  hasMore: boolean;
}

/** Last room row a member already had in its prompt. */
export interface RoomMessageCursor {
  createdAt: number;
  id: string;
}

/** A member whose turn is running; `speakAfter` is the last room row when it started. */
export interface RoomSpeakerState {
  botId: string;
  speakAfter?: RoomMessageCursor;
  /** Notes owned by this turn, retained until its answer is posted. Older states omit this. */
  followUps?: string[];
}

/** Durable drain state so a crash can resume without a double speech. */
export interface RoomRuntimeState {
  /** Members whose turns are running, oldest first (a long turn does not hold the others up). */
  speakers: RoomSpeakerState[];
  queue: string[];
  paused: boolean;
  relayUsed: number;
  round: number;
  followUps: Record<string, string[]>;
}

export interface StoredRoomRuntimeState extends RoomRuntimeState {
  roomId: RoomId;
}

const ROOM_COLUMNS =
  "id, name, avatar, member_ids_json, admin_id, topic, created_at, updated_at";
const MESSAGE_COLUMNS =
  "id, room_id, author_bot_id, role, text, attachments_json, client_id, created_at";
const TOOL_COLUMNS =
  "id, bot_id, message_id, name, class, summary, intent, status, output, started_at, ended_at";

const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 200;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_HISTORY_LIMIT;
  return Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.trunc(limit)));
}

function parseMemberIds(raw: string): BotId[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("member_ids_json: expected string array");
  }
  return parsed;
}

function parseAttachments(raw: string | null): Attachment[] | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("attachments_json: expected array");
  }
  const attachments = parsed.flatMap((item) => {
    const attachment = parseAttachment(item);
    return attachment === undefined ? [] : [attachment];
  });
  return attachments.length > 0 ? attachments : undefined;
}

function toRoom(row: Row): RoomConfigView {
  return {
    id: readString(row, "id"),
    name: readString(row, "name"),
    avatar: readNullableString(row, "avatar"),
    memberIds: parseMemberIds(readString(row, "member_ids_json")),
    adminId: readString(row, "admin_id"),
    topic: readString(row, "topic"),
    createdAt: readNumber(row, "created_at"),
    updatedAt: readNumber(row, "updated_at"),
  };
}

function parseStringArray(raw: string, label: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error(`${label}: expected string array`);
  }
  return parsed;
}

function parseFollowUps(raw: string): Record<string, string[]> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("follow_ups_json: expected object");
  }
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
      throw new Error("follow_ups_json: expected string arrays");
    }
    result[key] = value;
  }
  return result;
}

function parseSpeakers(raw: string): RoomSpeakerState[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("speakers_json: expected array");
  return parsed.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("speakers_json: expected objects");
    const { botId, speakAfter, followUps } = item as { botId?: unknown; speakAfter?: unknown; followUps?: unknown };
    if (typeof botId !== "string" || botId === "") throw new Error("speakers_json: botId");
    if (followUps !== undefined && (!Array.isArray(followUps) || !followUps.every((note: unknown) => typeof note === "string"))) {
      throw new Error("speakers_json: followUps");
    }
    const cursor = speakAfter as { createdAt?: unknown; id?: unknown } | undefined | null;
    return {
      botId,
      ...(typeof cursor?.createdAt === "number" && typeof cursor.id === "string"
        ? { speakAfter: { createdAt: cursor.createdAt, id: cursor.id } } : {}),
      ...(followUps !== undefined ? { followUps: followUps as string[] } : {}),
    };
  });
}

function toRuntimeState(row: Row): StoredRoomRuntimeState {
  return {
    roomId: readString(row, "room_id"),
    speakers: parseSpeakers(readString(row, "speakers_json")),
    queue: parseStringArray(readString(row, "queue_json"), "queue_json"),
    paused: readNumber(row, "paused") !== 0,
    relayUsed: readNumber(row, "relay_used"),
    round: readNumber(row, "round"),
    followUps: parseFollowUps(readString(row, "follow_ups_json")),
  };
}

function toMessage(row: Row): RoomMessage {
  const clientId = readNullableString(row, "client_id");
  return {
    ...(clientId !== null ? { clientId } : {}),
    id: readString(row, "id"),
    roomId: readString(row, "room_id"),
    authorBotId: readString(row, "author_bot_id"),
    role: parseRole(readString(row, "role")),
    text: readString(row, "text"),
    attachments: parseAttachments(readNullableString(row, "attachments_json")),
    createdAt: readNumber(row, "created_at"),
  };
}

function parseRole(value: string): RoomMessageRole {
  if (value === "user" || value === "assistant" || value === "system") return value;
  throw new Error(`unknown room message role in database: ${value}`);
}

function parseToolClass(value: string): ToolClass {
  if (value === "deliverable" || value === "card" || value === "silent" || value === "activity") return value;
  throw new Error(`unknown tool class in database: ${value}`);
}

function parseToolStatus(value: string): ToolCallView["status"] {
  if (value === "running" || value === "ok" || value === "error" || value === "cancelled") return value;
  throw new Error(`unknown tool status in database: ${value}`);
}

function toToolCall(row: Row, roomId: RoomId): ToolCallView {
  const tool: ToolCallView = {
    id: readString(row, "id"),
    botId: readString(row, "bot_id"),
    roomId,
    messageId: readString(row, "message_id"),
    name: readString(row, "name"),
    class: parseToolClass(readString(row, "class")),
    summary: readString(row, "summary"),
    status: parseToolStatus(readString(row, "status")),
    startedAt: readNumber(row, "started_at"),
  };
  const intent = readNullableString(row, "intent");
  const output = readNullableString(row, "output");
  const endedAt = readNullableNumber(row, "ended_at");
  if (intent !== null) tool.intent = intent;
  if (output !== null) tool.output = output;
  if (endedAt !== null) tool.endedAt = endedAt;
  return tool;
}

export function roomMessageToChat(row: RoomMessage): ChatMessage {
  const message: ChatMessage = {
    id: row.id,
    botId: row.authorBotId,
    roomId: row.roomId,
    role: row.role,
    text: row.text,
    createdAt: row.createdAt,
  };
  if (row.attachments !== undefined) message.attachments = row.attachments;
  if (row.clientId !== undefined) message.clientId = row.clientId;
  if (row.role === "user") message.origin = "human";
  if (row.role === "assistant") message.origin = "bot";
  return message;
}

/** Room configs and shared transcripts, scoped to the owner. */
export class RoomsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;

  constructor(db: DatabaseSync, userId = OWNER_USER_ID) {
    this.db = db;
    this.userId = userId;
  }

  list(): RoomConfigView[] {
    return this.db
      .prepare(`SELECT ${ROOM_COLUMNS} FROM rooms WHERE user_id = ? ORDER BY created_at ASC, id ASC`)
      .all(this.userId)
      .map(toRoom);
  }

  get(id: string): RoomConfigView | undefined {
    const row = this.db
      .prepare(`SELECT ${ROOM_COLUMNS} FROM rooms WHERE user_id = ? AND id = ?`)
      .get(this.userId, id);
    return row === undefined ? undefined : toRoom(row);
  }

  create(input: NewRoom): RoomConfigView {
    if (this.get(input.id) !== undefined) {
      throw new Error(`room already exists: ${input.id}`);
    }
    const now = input.createdAt ?? Date.now();
    const updatedAt = input.updatedAt ?? now;
    this.db
      .prepare(
        `INSERT INTO rooms
           (id, user_id, name, avatar, member_ids_json, admin_id, topic, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        this.userId,
        input.name,
        input.avatar === undefined ? null : input.avatar,
        JSON.stringify(input.memberIds),
        input.adminId,
        input.topic ?? "",
        now,
        updatedAt,
      );
    const room = this.get(input.id);
    if (room === undefined) {
      throw new Error(`room not found after insert: ${input.id}`);
    }
    return room;
  }

  update(id: string, patch: RoomPatch): RoomConfigView | undefined {
    const assignments: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.name !== undefined) {
      assignments.push("name = ?");
      values.push(patch.name);
    }
    if (patch.avatar !== undefined) {
      assignments.push("avatar = ?");
      values.push(patch.avatar);
    }
    if (patch.memberIds !== undefined) {
      assignments.push("member_ids_json = ?");
      values.push(JSON.stringify(patch.memberIds));
    }
    if (patch.adminId !== undefined) {
      assignments.push("admin_id = ?");
      values.push(patch.adminId);
    }
    if (patch.topic !== undefined) {
      assignments.push("topic = ?");
      values.push(patch.topic);
    }
    const updatedAt = patch.updatedAt ?? Date.now();
    assignments.push("updated_at = ?");
    values.push(updatedAt);
    const result = this.db
      .prepare(`UPDATE rooms SET ${assignments.join(", ")} WHERE user_id = ? AND id = ?`)
      .run(...values, this.userId, id);
    if (Number(result.changes) === 0) return undefined;
    return this.get(id);
  }

  delete(id: string): boolean {
    this.deleteMessages(id);
    this.clearRoomCursors(id);
    this.deleteRuntimeState(id);
    const result = this.db
      .prepare("DELETE FROM rooms WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(result.changes) > 0;
  }

  /** Rooms where this bot is the admin. */
  listByAdmin(botId: string): RoomConfigView[] {
    return this.db
      .prepare(
        `SELECT ${ROOM_COLUMNS} FROM rooms WHERE user_id = ? AND admin_id = ? ORDER BY id ASC`,
      )
      .all(this.userId, botId)
      .map(toRoom);
  }

  /** Rooms that list this bot as a member (admin or not). */
  listContaining(botId: string): RoomConfigView[] {
    return this.list().filter((room) => room.memberIds.includes(botId));
  }

  insertMessage(input: NewRoomMessage): RoomMessage {
    const createdAt = input.createdAt ?? Date.now();
    const attachmentsJson =
      input.attachments === undefined || input.attachments.length === 0
        ? null
        : JSON.stringify(input.attachments);
    this.db
      .prepare(
        `INSERT INTO room_messages
           (id, user_id, room_id, author_bot_id, role, text, attachments_json, client_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        this.userId,
        input.roomId,
        input.authorBotId,
        input.role,
        input.text,
        attachmentsJson,
        input.clientId ?? null,
        createdAt,
      );
    return {
      id: input.id,
      roomId: input.roomId,
      authorBotId: input.authorBotId,
      ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
      role: input.role,
      text: input.text,
      attachments: input.attachments === undefined || input.attachments.length === 0 ? undefined : input.attachments,
      createdAt,
    };
  }

  /**
   * Attach media to a row that is already in the room. A tool's image arrives after the row a
   * turn opened for its steps (see rooms/runtime.ts), so that row grows the attachments.
   */
  setMessageAttachments(roomId: RoomId, id: string, attachments: Attachment[]): void {
    this.db
      .prepare(
        `UPDATE room_messages SET attachments_json = ?
         WHERE user_id = ? AND room_id = ? AND id = ?`,
      )
      .run(attachments.length === 0 ? null : JSON.stringify(attachments), this.userId, roomId, id);
  }

  /**
   * Insert position of a row: the tie-break for rows of the same millisecond. Rows of a fast
   * turn share a `created_at`, and their uuids say nothing about the order they happened in,
   * so ordering by id alone reorders a transcript on every refresh.
   * Undefined when that row no longer exists (a room reset drops both rows and cursors).
   */
  private rowPosition(roomId: string, id: string): number | undefined {
    const row = this.db
      .prepare(
        "SELECT rowid AS row_position FROM room_messages WHERE user_id = ? AND room_id = ? AND id = ?",
      )
      .get(this.userId, roomId, id);
    if (row === undefined) return undefined;
    const value = row["row_position"];
    if (typeof value === "number") return value;
    return typeof value === "bigint" ? Number(value) : undefined;
  }

  /**
   * Messages in the order they were posted (created_at, then insert position). When `after` is
   * set, only rows strictly after that cursor — used to prompt a member with unseen traffic.
   */
  listMessagesSince(
    roomId: string,
    after?: { createdAt: number; id: string },
  ): RoomMessage[] {
    const order = "ORDER BY created_at ASC, rowid ASC";
    if (after === undefined) {
      const rows = this.db
        .prepare(
          `SELECT ${MESSAGE_COLUMNS} FROM room_messages
           WHERE user_id = ? AND room_id = ?
           ${order}`,
        )
        .all(this.userId, roomId);
      return rows.map(toMessage);
    }
    const position = this.rowPosition(roomId, after.id);
    // A cursor whose row is gone can only be placed in time; every later row is unseen.
    const rows =
      position === undefined
        ? this.db
            .prepare(
              `SELECT ${MESSAGE_COLUMNS} FROM room_messages
               WHERE user_id = ? AND room_id = ?
                 AND created_at > ?
               ${order}`,
            )
            .all(this.userId, roomId, after.createdAt)
        : this.db
            .prepare(
              `SELECT ${MESSAGE_COLUMNS} FROM room_messages
               WHERE user_id = ? AND room_id = ?
                 AND (created_at > ? OR (created_at = ? AND rowid > ?))
               ${order}`,
            )
            .all(this.userId, roomId, after.createdAt, after.createdAt, position);
    return rows.map(toMessage);
  }

  history(roomId: string, query: RoomHistoryQuery = {}): RoomHistoryPage {
    const limit = clampLimit(query.limit);
    const messages = this.listMessagesSince(roomId).map(roomMessageToChat);
    const filtered = messagesBefore(messages, query.before);
    const hasMore = filtered.length > limit;
    const page = hasMore ? filtered.slice(filtered.length - limit) : filtered;
    return { messages: page, hasMore };
  }

  lastMessageAt(roomId: string): number | undefined {
    const row = this.db
      .prepare(
        `SELECT MAX(created_at) AS last_at FROM room_messages WHERE user_id = ? AND room_id = ?`,
      )
      .get(this.userId, roomId);
    if (row === undefined) return undefined;
    const value = row["last_at"];
    if (value === null || value === undefined) return undefined;
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    return undefined;
  }

  deleteMessages(roomId: string): number {
    // The steps a turn ran go with the rows they hung under: a room reset starts clean.
    this.deleteTools(roomId);
    const result = this.db
      .prepare("DELETE FROM room_messages WHERE user_id = ? AND room_id = ?")
      .run(this.userId, roomId);
    return Number(result.changes);
  }

  /**
   * Store a step under the assistant message that ran it. A call is updated as it runs
   * (running → ok/error/cancelled), so the same id overwrites its row.
   */
  upsertTool(roomId: RoomId, tool: ToolCallView): void {
    this.db
      .prepare(
        `INSERT INTO room_tool_calls
           (user_id, room_id, id, bot_id, message_id, name, class, summary, intent, status,
            output, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, room_id, id) DO UPDATE SET
           message_id = excluded.message_id,
           status = excluded.status,
           summary = excluded.summary,
           intent = excluded.intent,
           output = excluded.output,
           ended_at = excluded.ended_at`,
      )
      .run(
        this.userId,
        roomId,
        tool.id,
        tool.botId,
        tool.messageId,
        tool.name,
        tool.class,
        tool.summary,
        tool.intent ?? null,
        tool.status,
        tool.output ?? null,
        tool.startedAt,
        tool.endedAt ?? null,
      );
  }

  /** Steps of the given messages, oldest first — one history page's worth. */
  listTools(roomId: string, messageIds: readonly string[]): ToolCallView[] {
    if (messageIds.length === 0) return [];
    const placeholders = messageIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${TOOL_COLUMNS} FROM room_tool_calls
         WHERE user_id = ? AND room_id = ? AND message_id IN (${placeholders})
         ORDER BY started_at ASC, rowid ASC`,
      )
      .all(this.userId, roomId, ...messageIds);
    return rows.map((row) => toToolCall(row, roomId));
  }

  deleteTools(roomId: string): void {
    this.db
      .prepare("DELETE FROM room_tool_calls WHERE user_id = ? AND room_id = ?")
      .run(this.userId, roomId);
  }

  /** The last row this member was prompted with, or undefined on a fresh room. */
  getCursor(roomId: string, botId: string): RoomMessageCursor | undefined {
    const row = this.db
      .prepare(
        `SELECT message_created_at, message_id FROM room_cursors
         WHERE user_id = ? AND room_id = ? AND bot_id = ?`,
      )
      .get(this.userId, roomId, botId);
    if (row === undefined) return undefined;
    return {
      createdAt: readNumber(row, "message_created_at"),
      id: readString(row, "message_id"),
    };
  }

  setCursor(roomId: string, botId: string, cursor: RoomMessageCursor): void {
    this.db
      .prepare(
        `INSERT INTO room_cursors (user_id, room_id, bot_id, message_created_at, message_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, room_id, bot_id) DO UPDATE SET
           message_created_at = excluded.message_created_at,
           message_id = excluded.message_id`,
      )
      .run(this.userId, roomId, botId, cursor.createdAt, cursor.id);
  }

  /** The last private-chat message this member's room session was given. */
  getPrivateCursor(roomId: string, botId: string): RoomMessageCursor | undefined {
    const row = this.db
      .prepare(
        `SELECT message_created_at, message_id FROM room_private_cursors
         WHERE user_id = ? AND room_id = ? AND bot_id = ?`,
      )
      .get(this.userId, roomId, botId);
    if (row === undefined) return undefined;
    return {
      createdAt: readNumber(row, "message_created_at"),
      id: readString(row, "message_id"),
    };
  }

  setPrivateCursor(roomId: string, botId: string, cursor: RoomMessageCursor): void {
    this.db
      .prepare(
        `INSERT INTO room_private_cursors (user_id, room_id, bot_id, message_created_at, message_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, room_id, bot_id) DO UPDATE SET
           message_created_at = excluded.message_created_at,
           message_id = excluded.message_id`,
      )
      .run(this.userId, roomId, botId, cursor.createdAt, cursor.id);
  }

  clearCursor(roomId: string, botId: string): void {
    for (const table of ["room_cursors", "room_private_cursors"]) {
      this.db
        .prepare(`DELETE FROM ${table} WHERE user_id = ? AND room_id = ? AND bot_id = ?`)
        .run(this.userId, roomId, botId);
    }
  }

  clearRoomCursors(roomId: string): void {
    for (const table of ["room_cursors", "room_private_cursors"]) {
      this.db
        .prepare(`DELETE FROM ${table} WHERE user_id = ? AND room_id = ?`)
        .run(this.userId, roomId);
    }
  }

  getRuntimeState(roomId: string): RoomRuntimeState | undefined {
    const row = this.db
      .prepare(
        `SELECT room_id, speakers_json, queue_json, paused, relay_used, round, follow_ups_json
         FROM room_runtime_state WHERE user_id = ? AND room_id = ?`,
      )
      .get(this.userId, roomId);
    if (row === undefined) return undefined;
    const { roomId: _roomId, ...state } = toRuntimeState(row);
    return state;
  }

  listRuntimeStates(): StoredRoomRuntimeState[] {
    return this.db
      .prepare(
        `SELECT room_id, speakers_json, queue_json, paused, relay_used, round, follow_ups_json
         FROM room_runtime_state WHERE user_id = ?`,
      )
      .all(this.userId)
      .map(toRuntimeState);
  }

  setRuntimeState(roomId: string, state: RoomRuntimeState): void {
    this.db
      .prepare(
        `INSERT INTO room_runtime_state
           (user_id, room_id, speakers_json, queue_json, paused, relay_used, round, follow_ups_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, room_id) DO UPDATE SET
           speakers_json = excluded.speakers_json,
           queue_json = excluded.queue_json,
           paused = excluded.paused,
           relay_used = excluded.relay_used,
           round = excluded.round,
           follow_ups_json = excluded.follow_ups_json`,
      )
      .run(
        this.userId,
        roomId,
        JSON.stringify(state.speakers),
        JSON.stringify(state.queue),
        state.paused ? 1 : 0,
        state.relayUsed,
        state.round,
        JSON.stringify(state.followUps),
      );
  }

  deleteRuntimeState(roomId: string): void {
    this.db
      .prepare("DELETE FROM room_runtime_state WHERE user_id = ? AND room_id = ?")
      .run(this.userId, roomId);
  }
}
