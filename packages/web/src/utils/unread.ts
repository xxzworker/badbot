import { isSilentReply } from "@pibot/protocol";
import type { ChatMessage, ConversationState, SidebarPreview } from "../types.js";

export const LAST_READ_STORAGE_KEY = "pibot.lastRead";

export type LastReadAt = Record<string, number>;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): StorageLike | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/** Reads the per-browser read anchors, ignoring malformed entries from older builds. */
export function loadLastRead(storage: StorageLike | undefined = browserStorage()): LastReadAt {
  if (storage === undefined) return {};
  try {
    const raw = storage.getItem(LAST_READ_STORAGE_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: LastReadAt = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function saveLastRead(lastRead: LastReadAt, storage: StorageLike | undefined = browserStorage()): void {
  if (storage === undefined) return;
  try {
    storage.setItem(LAST_READ_STORAGE_KEY, JSON.stringify(lastRead));
  } catch {
    // Private mode / storage full: unread state remains correct for this page.
  }
}

/** Advances a read anchor without ever moving it backwards. */
export function markConversationRead(lastRead: LastReadAt, key: string, newestAt: number): LastReadAt {
  if (!Number.isFinite(newestAt) || newestAt < 0 || (lastRead[key] !== undefined && lastRead[key] >= newestAt)) {
    return lastRead;
  }
  return { ...lastRead, [key]: newestAt };
}

/** The initial anchor makes an upgrade from an older release start with no false unread pills. */
export function initializeLastRead(lastRead: LastReadAt, newestAtByKey: Readonly<Record<string, number>>): LastReadAt {
  let next = lastRead;
  for (const [key, newestAt] of Object.entries(newestAtByKey)) {
    if (next[key] !== undefined || !Number.isFinite(newestAt) || newestAt < 0) continue;
    next = { ...next, [key]: newestAt };
  }
  return next;
}

/**
 * The newest message the owner can have seen. A bot reply is created when it starts (createdAt is
 * then) but only shows once finished, so the one still being written, or still empty, does not
 * count: leaving the chat before it lands must leave it unread.
 */
export function newestSeenAt(conversation: Pick<ConversationState, "messages" | "streamingMessageId">): number | null {
  let newest: number | null = null;
  for (const message of conversation.messages) {
    if (message.id === conversation.streamingMessageId) continue;
    if (message.role === "assistant" && !isUnreadAssistantMessage(message)) continue;
    if (newest === null || message.createdAt > newest) newest = message.createdAt;
  }
  return newest;
}

/** Matches desktop notification eligibility, including image-only assistant replies. */
export function isUnreadAssistantMessage(message: ChatMessage): boolean {
  if (message.role !== "assistant") return false;
  if ((message.attachments?.length ?? 0) > 0) return true;
  return message.text.trim() !== "" && !isSilentReply(message.text);
}

export function countUnreadMessages(messages: readonly ChatMessage[], lastReadAt: number | undefined): number {
  if (lastReadAt === undefined) return 0;
  return messages.filter((message) => isUnreadAssistantMessage(message) && message.createdAt > lastReadAt).length;
}

export interface ConversationUnreadInput {
  conversation: ConversationState | undefined;
  preview: SidebarPreview | undefined;
  lastReadAt: number | undefined;
}

/** Uses loaded bubbles when available and the server's last-message preview otherwise. */
export function countConversationUnread(input: ConversationUnreadInput): number {
  const { conversation, preview, lastReadAt } = input;
  if (conversation !== undefined && conversation.messages.length > 0) {
    return countUnreadMessages(conversation.messages, lastReadAt);
  }
  if (lastReadAt === undefined || preview === undefined || preview.time <= lastReadAt) return 0;
  return preview.text.trim() === "" || isSilentReply(preview.text) ? 0 : 1;
}

export function formatUnreadCount(count: number): string {
  return count > 99 ? "99+" : String(Math.max(0, count));
}

export function shouldMarkRead(input: {
  activeKey: string | null;
  key: string;
  hidden: boolean;
  focused: boolean;
}): boolean {
  return input.activeKey === input.key && !input.hidden && input.focused;
}
