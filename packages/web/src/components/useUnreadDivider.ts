import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "../types.js";
import { messageRowKey } from "../utils/chatView.js";
import { isUnreadAssistantMessage, loadLastRead } from "../utils/unread.js";

/**
 * The first message that was unread when this conversation was opened: the 「新消息」 line goes
 * above it (the chat itself opens at its latest message). The read anchor is captured as the chat
 * opens, because being open marks it read right after.
 */
export function useOpenedUnread(conversationKey: string, messages: readonly ChatMessage[]): ChatMessage | null {
  const opened = useRef<{ key: string; readAt: number | undefined } | null>(null);
  if (opened.current?.key !== conversationKey) {
    opened.current = { key: conversationKey, readAt: loadLastRead()[conversationKey] };
  }
  const readAt = opened.current.readAt;
  return useMemo(
    () => (readAt === undefined ? null : messages.find((m) => isUnreadAssistantMessage(m) && m.createdAt > readAt) ?? null),
    [messages, readAt],
  );
}

/**
 * Where the 「新消息」 divider goes: the first message that landed while the reader was scrolled
 * up. Anchored when the unread badge goes 0 → N (not on every bump), so the line marks where
 * reading left off. It stays while they read down so they can see the boundary, and goes away
 * when they jump to the bottom with the button, send something themselves, or switch chats.
 * Keys are messageRowKey (clientId first) so an optimistic send swapping ids doesn't lose it, and
 * older history paging in at the top never counts: it doesn't move the last-seen message.
 */
export function useUnreadDivider(input: {
  resetKey: string;
  messages: readonly ChatMessage[];
  isScrolledUp: boolean;
  unreadCount: number;
  /** Row key of the message that was unread when the conversation opened (useOpenedUnread). */
  openedAnchorKey?: string | null;
}): { anchorKey: string | null; clear: () => void } {
  const { resetKey, messages, isScrolledUp, unreadCount, openedAnchorKey = null } = input;
  const [anchorKey, setAnchorKey] = useState<string | null>(null);
  const lastSeenKey = useRef<string | null>(null);
  const prevUnread = useRef(0);
  const prevResetKey = useRef(resetKey);
  const prevOpenedAnchor = useRef<string | null>(null);
  const prevLastKey = useRef<string | null>(null);

  const last = messages.at(-1);
  const lastKey = last ? messageRowKey(last) : null;

  useLayoutEffect(() => {
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      prevUnread.current = 0;
      prevLastKey.current = lastKey;
      lastSeenKey.current = lastKey;
      prevOpenedAnchor.current = openedAnchorKey;
      setAnchorKey(openedAnchorKey);
      return;
    }

    if (prevOpenedAnchor.current !== openedAnchorKey) {
      prevOpenedAnchor.current = openedAnchorKey;
      if (openedAnchorKey !== null) setAnchorKey(openedAnchorKey);
    }

    // The owner's own send means they're caught up.
    if (last?.role === "user" && lastKey !== prevLastKey.current && prevLastKey.current !== null) {
      setAnchorKey(null);
    }
    prevLastKey.current = lastKey;

    if (unreadCount > 0 && prevUnread.current === 0) {
      const seenAt =
        lastSeenKey.current === null
          ? -1
          : messages.findIndex((m) => messageRowKey(m) === lastSeenKey.current);
      const firstNew = seenAt >= 0 ? messages[seenAt + 1] : messages[messages.length - unreadCount];
      setAnchorKey(firstNew ? messageRowKey(firstNew) : null);
    }
    prevUnread.current = unreadCount;

    // Following the bottom: everything on screen is read.
    if (!isScrolledUp) lastSeenKey.current = lastKey;
  }, [resetKey, lastKey, last?.role, messages, isScrolledUp, unreadCount, openedAnchorKey]);

  const clear = useCallback(() => setAnchorKey(null), []);
  return { anchorKey, clear };
}

/**
 * The row the divider sits above. The anchored message may not be a visible row (a tool-only or
 * NO_REPLY turn in bot mode), so take the first row at or after it.
 */
export function unreadDividerRowKey(
  anchorKey: string | null,
  messages: readonly ChatMessage[],
  rowKeys: readonly string[],
): string | null {
  if (anchorKey === null) return null;
  const order = new Map<string, number>();
  messages.forEach((m, i) => order.set(messageRowKey(m), i));
  const anchorAt = order.get(anchorKey);
  if (anchorAt === undefined) return null;
  for (const key of rowKeys) {
    const at = order.get(key);
    if (at !== undefined && at >= anchorAt) return key;
  }
  return null;
}

export function useUnreadDividerRow(
  anchorKey: string | null,
  messages: readonly ChatMessage[],
  rowKeys: readonly string[],
): string | null {
  return useMemo(() => unreadDividerRowKey(anchorKey, messages, rowKeys), [anchorKey, messages, rowKeys]);
}
