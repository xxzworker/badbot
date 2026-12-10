import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { assistantMessageText } from "../events.js";
import { archiveDir, sessionsDir } from "../paths.js";
import { readNumber, readString, type Row } from "../store/rows.js";
import { SearchIndex, type SearchMessageInput } from "../store/search-repo.js";
import { isHiddenPrivateUserText } from "../history.js";
import { isRoomPromptText } from "../rooms/prompt.js";
import { stripSteerPrefix } from "../steer.js";
import {
  messageUserBubbleId,
  messageUserTextFromArgs,
  MESSAGE_USER_TOOL_NAME,
} from "../tools/message-user.js";

function timestampOf(message: { timestamp?: number }, fallbackIso: string): number {
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
    return message.timestamp;
  }
  const parsed = Date.parse(fallbackIso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function textOfUserMessage(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function asIndex(store: DatabaseSync | SearchIndex): SearchIndex {
  return store instanceof SearchIndex ? store : new SearchIndex(store);
}

/** Incremental index of one user/assistant message. Idempotent by (botId, messageId). */
export function indexMessage(store: DatabaseSync | SearchIndex, input: SearchMessageInput): void {
  asIndex(store).upsert(input);
}

/**
 * Index user + assistant text from a pi JSONL session file. Tool output is skipped.
 * `message_user` calls are synthetic assistant bubbles in the history view, so
 * index their text under the same stable ids as history. Idempotent by message id.
 */
export function indexSessionFile(
  store: DatabaseSync | SearchIndex,
  path: string,
  botId: string,
  archived: boolean,
): number {
  if (!existsSync(path)) return 0;
  const index = asIndex(store);
  // Opening a persisted manager repairs torn tails. Read current sessions without writes.
  const fileEntries = parseSessionEntries(readFileSync(path, "utf8"));
  const header = fileEntries[0];
  if (header?.type !== "session") return 0;
  // v1 has no entry ids: pi must persist its migration once, or every read generates new ids
  // and duplicates search hits. v2 and later can migrate in memory without changing identities.
  const manager = (header.version ?? 1) < 2
    ? SessionManager.open(path)
    : SessionManager.inMemory(dirname(path), undefined, fileEntries);
  const entries = manager.getBranch();
  let count = 0;
  let skippingRoom = false;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    let role: "user" | "assistant";
    let text: string;
    if (message.role === "user") {
      role = "user";
      text = textOfUserMessage(message.content);
      if (isRoomPromptText(text)) {
        skippingRoom = true;
        continue;
      }
      skippingRoom = false;
      if (isHiddenPrivateUserText(text)) continue;
      // Index what the owner typed, not the envelope the model saw: the steer marker, the
      // date stamp and the media/file notes are machinery and would match every query.
      text = stripSteerPrefix(text);
    } else if (message.role === "assistant") {
      role = "assistant";
      text = assistantMessageText(message as AssistantMessage);
    } else {
      continue;
    }
    const createdAt = timestampOf(message, entry.timestamp);
    if (!skippingRoom && text.trim() !== "") {
      const upsert: SearchMessageInput = {
        botId,
        messageId: entry.id,
        role,
        text,
        createdAt,
      };
      if (archived) upsert.archived = true;
      index.upsert(upsert);
      count += 1;
    }

    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type !== "toolCall" || block.name !== MESSAGE_USER_TOOL_NAME) continue;
      const bubbleText = messageUserTextFromArgs(block.arguments);
      if (bubbleText === undefined || bubbleText.trim() === "") continue;
      const bubble: SearchMessageInput = {
        botId,
        messageId: messageUserBubbleId(block.id),
        role: "assistant",
        text: bubbleText,
        createdAt,
      };
      if (archived) bubble.archived = true;
      index.upsert(bubble);
      count += 1;
    }
  }
  return count;
}

function botIdFromSessionFile(name: string): string | undefined {
  if (!name.endsWith(".jsonl")) return undefined;
  const botId = name.slice(0, -".jsonl".length);
  return botId === "" ? undefined : botId;
}

/** archive files are `${botId}-${epochMs}.jsonl` (see archiveBotSession). */
function botIdFromArchiveFile(name: string): string | undefined {
  const match = /^(.+)-(\d+)\.jsonl$/.exec(name);
  const botId = match?.[1];
  return botId === undefined || botId === "" ? undefined : botId;
}

export interface BackfillResult {
  files: number;
  messages: number;
}

function indexRoomMessageRows(index: SearchIndex, db: DatabaseSync): number {
  const rows = db
    .prepare(
      `SELECT id, room_id, author_bot_id, role, text, created_at
       FROM room_messages
       WHERE role IN ('user', 'assistant')`,
    )
    .all();
  let count = 0;
  for (const row of rows) {
    const role = readString(row as Row, "role");
    if (role !== "user" && role !== "assistant") continue;
    const text = readString(row as Row, "text");
    if (text.trim() === "") continue;
    index.upsert({
      botId: readString(row as Row, "author_bot_id"),
      roomId: readString(row as Row, "room_id"),
      messageId: readString(row as Row, "id"),
      role,
      text,
      createdAt: readNumber(row as Row, "created_at"),
    });
    count += 1;
  }
  return count;
}

function roomIdFromArchiveFolder(name: string): string | undefined {
  const match = /^(.+)-(\d+)$/.exec(name);
  const roomId = match?.[1];
  return roomId === undefined || roomId === "" ? undefined : roomId;
}

/** A damaged source must not prevent unrelated conversations from being indexed. */
function indexTranscriptSafely(path: string, index: () => number): number {
  try {
    return index();
  } catch {
    // Name the file without logging JSON parse errors, which may quote private message text.
    console.warn(`[pibot] search: skipped unreadable transcript ${path}`);
    return 0;
  }
}

function indexArchivedRoomTranscript(index: SearchIndex, file: string, roomId: string): number {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed)) return 0;
  let count = 0;
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const role = record["role"];
    const text = record["text"];
    const id = record["id"];
    const botId = record["botId"];
    const createdAt = record["createdAt"];
    if (role !== "user" && role !== "assistant") continue;
    if (typeof text !== "string" || text.trim() === "") continue;
    if (typeof id !== "string" || id === "") continue;
    index.upsert({
      botId: typeof botId === "string" ? botId : "",
      roomId,
      messageId: id,
      role,
      text,
      createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0,
      archived: true,
    });
    count += 1;
  }
  return count;
}

function indexArchivedRoomTranscripts(index: SearchIndex, dataDir: string): { files: number; messages: number } {
  const root = join(archiveDir(dataDir), "rooms");
  if (!existsSync(root)) return { files: 0, messages: 0 };
  let files = 0;
  let messages = 0;
  for (const name of readdirSync(root)) {
    const roomId = roomIdFromArchiveFolder(name);
    if (roomId === undefined) continue;
    const file = join(root, name, "transcript.json");
    if (!existsSync(file)) continue;
    files += 1;
    messages += indexTranscriptSafely(file, () => indexArchivedRoomTranscript(index, file, roomId));
  }
  return { files, messages };
}

/** Index `${dataDir}/sessions/*.jsonl` and `${dataDir}/archive/*.jsonl`. */
export function backfillSearchIndex(store: DatabaseSync | SearchIndex, dataDir: string): BackfillResult {
  const index = asIndex(store);
  let files = 0;
  let messages = 0;

  const sessions = sessionsDir(dataDir);
  if (existsSync(sessions)) {
    for (const name of readdirSync(sessions)) {
      const botId = botIdFromSessionFile(name);
      if (botId === undefined) continue;
      const file = join(sessions, name);
      messages += indexTranscriptSafely(file, () => indexSessionFile(index, file, botId, false));
      files += 1;
    }
  }

  const archived = archiveDir(dataDir);
  if (existsSync(archived)) {
    for (const name of readdirSync(archived)) {
      const botId = botIdFromArchiveFile(name);
      if (botId === undefined) continue;
      const file = join(archived, name);
      messages += indexTranscriptSafely(file, () => indexSessionFile(index, file, botId, true));
      files += 1;
    }
  }

  if (!(store instanceof SearchIndex)) {
    messages += indexRoomMessageRows(index, store);
  }
  const archivedRooms = indexArchivedRoomTranscripts(index, dataDir);
  files += archivedRooms.files;
  messages += archivedRooms.messages;

  return { files, messages };
}
