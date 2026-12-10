import type { ChatMessage, HistoryBefore } from "@pibot/protocol";

/** Entry order breaks timestamp ties; random entry IDs must never be sorted lexically. */
export function messagesBefore(messages: ChatMessage[], before?: HistoryBefore): ChatMessage[] {
  if (before === undefined) return messages;
  if (typeof before === "number") return messages.filter((message) => message.createdAt < before);
  const position = messages.findIndex((message) => message.id === before.id && message.createdAt === before.createdAt);
  if (position >= 0) return messages.slice(0, position);
  // A deleted/reset cursor cannot identify a tie. Retain the legacy time-range fallback.
  return messages.filter((message) => message.createdAt < before.createdAt);
}
