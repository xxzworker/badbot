import type { ChatMessage } from "../types.js";

/** Enough of a reply for a screen reader to read in one breath. */
const SNIPPET_MAX = 60;

/** First sentence of a reply (or its first 60 characters), with whitespace collapsed. */
export function replySnippet(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  const stop = flat.search(/[。！？!?]/);
  const sentence = stop === -1 ? flat : flat.slice(0, stop + 1);
  if (sentence.length <= SNIPPET_MAX) return sentence;
  return `${sentence.slice(0, SNIPPET_MAX).trimEnd()}…`;
}

/**
 * What the chat's polite live region should say: the last *finished* assistant reply, with the
 * speaker's name. A reply that is still streaming is skipped, because a live region over the stream
 * would read the answer out again on every delta.
 */
export function completedReplyAnnouncement(
  messages: readonly ChatMessage[],
  streamingMessageId: string | null,
  nameOf: (message: ChatMessage) => string | null,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    if (message.id === streamingMessageId) continue;
    const snippet = replySnippet(message.text);
    if (snippet === "") continue;
    const name = nameOf(message);
    return name === null || name === "" ? snippet : `${name} 回复了：${snippet}`;
  }
  return "";
}
