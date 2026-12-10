import { isAttachmentKind, type Attachment } from "@pibot/protocol";
import type { ConversationKey } from "../types.js";

const STORAGE_PREFIX = "pibot_draft_";
const ATTACHMENTS_PREFIX = "pibot_draft_attachments_";

/** Keep direct-chat keys compatible with the composer used before reducer-backed drafts. */
function storageKey(key: ConversationKey): string {
  const [kind, id] = key.split(":", 2);
  return `${STORAGE_PREFIX}${kind === "room" ? `room_${id ?? ""}` : id ?? ""}`;
}

function attachmentsStorageKey(key: ConversationKey): string {
  return `${ATTACHMENTS_PREFIX}${storageKey(key).slice(STORAGE_PREFIX.length)}`;
}

export function loadDraft(key: ConversationKey): string {
  try {
    return localStorage.getItem(storageKey(key)) ?? "";
  } catch {
    return "";
  }
}

export function saveDraft(key: ConversationKey, text: string): void {
  try {
    if (text === "") localStorage.removeItem(storageKey(key));
    else localStorage.setItem(storageKey(key), text);
  } catch {
    // Ignore storage quota / restriction errors.
  }
}

/** Only what the chip can render again: a served media path plus its kind. */
function isDraftAttachment(value: unknown): value is Attachment {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.url !== "string") return false;
  if (!candidate.url.startsWith("/") && !/^https?:\/\//.test(candidate.url)) return false;
  if (!isAttachmentKind(candidate.kind)) return false;
  if (candidate.name !== undefined && typeof candidate.name !== "string") return false;
  if (candidate.size !== undefined && typeof candidate.size !== "number") return false;
  return true;
}

/** Attachments waiting in a conversation, so switching chats doesn't silently drop them. */
export function loadDraftAttachments(key: ConversationKey): Attachment[] {
  try {
    const raw = localStorage.getItem(attachmentsStorageKey(key));
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isDraftAttachment);
  } catch {
    return [];
  }
}

export function saveDraftAttachments(key: ConversationKey, attachments: readonly Attachment[]): void {
  try {
    if (attachments.length === 0) localStorage.removeItem(attachmentsStorageKey(key));
    else localStorage.setItem(attachmentsStorageKey(key), JSON.stringify(attachments));
  } catch {
    // Ignore storage quota / restriction errors.
  }
}
