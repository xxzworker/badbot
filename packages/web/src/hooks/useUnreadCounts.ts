import { useCallback, useEffect, useMemo, useState } from "react";
import type { BotId, BotView, RoomView } from "@pibot/protocol";
import type { ConversationKey, ConversationState, SidebarPreview } from "../types.js";
import {
  countConversationUnread,
  initializeLastRead,
  loadLastRead,
  markConversationRead,
  newestSeenAt,
  saveLastRead,
  shouldMarkRead,
  type LastReadAt,
} from "../utils/unread.js";
import { useBranding } from "../branding/BrandingContext.js";
import { useStableRecord } from "./useStableRecord.js";

interface UseUnreadCountsInput {
  bots: readonly BotView[];
  rooms: readonly RoomView[];
  conversations: Readonly<Partial<Record<ConversationKey, ConversationState>>>;
  previews: Readonly<Partial<Record<string, SidebarPreview>>>;
  /** The conversation on screen, or null. */
  activeKey: ConversationKey | null;
  mutedBots: readonly BotId[] | undefined;
}

export interface UnreadCountsResult {
  counts: Record<string, number>;
  markRead: (key: ConversationKey) => void;
}

/**
 * Telegram's unread counts: per conversation, the bot messages newer than when the owner last
 * looked at it (kept per browser). Also drives the desktop badge with the total over unmuted chats.
 */
export function useUnreadCounts({
  bots,
  rooms,
  conversations,
  previews,
  activeKey,
  mutedBots,
}: UseUnreadCountsInput): UnreadCountsResult {
  const { name: brandName } = useBranding();
  const [lastReadAt, setLastReadAt] = useState<LastReadAt>(() => loadLastRead());

  const conversationKeys = useMemo<ConversationKey[]>(
    () => [
      ...bots.map((bot): ConversationKey => `bot:${bot.id}`),
      ...rooms.map((room): ConversationKey => `room:${room.id}`),
    ],
    [bots, rooms],
  );
  // Kept by identity while no count changes, so a streamed token leaves markRead and the chat list alone.
  const newestAtByKey = useStableRecord(useMemo(() => {
    const result: Record<string, number> = {};
    for (const key of conversationKeys) {
      const conversation = conversations[key];
      const historyNewest = conversation === undefined ? null : newestSeenAt(conversation);
      const previewNewest = previews[key]?.time ?? null;
      const newest = historyNewest ?? previewNewest;
      if (newest !== null) result[key] = newest;
    }
    return result;
  }, [conversationKeys, conversations, previews]));

  // A newly installed version starts each known conversation at its newest message, avoiding a
  // wall of unread pills on upgrade. Later replies move the count past this persisted anchor.
  useEffect(() => {
    setLastReadAt((current) => {
      const next = initializeLastRead(current, newestAtByKey);
      if (next === current) return current;
      saveLastRead(next);
      return next;
    });
  }, [newestAtByKey]);

  const activeNewestAt = activeKey === null ? null : newestAtByKey[activeKey] ?? null;

  const markRead = useCallback(
    (key: ConversationKey): void => {
      const newestAt = newestAtByKey[key];
      if (newestAt === undefined) return;
      setLastReadAt((current) => {
        const next = markConversationRead(current, key, newestAt);
        if (next === current) return current;
        saveLastRead(next);
        return next;
      });
    },
    [newestAtByKey],
  );

  // Read state follows the browser's actual attention, not merely the selected route. This is
  // rechecked on focus/visibility changes and whenever a newer message changes activeNewestAt.
  useEffect(() => {
    if (activeKey === null || activeNewestAt === null) return;
    const markIfVisible = (): void => {
      if (!shouldMarkRead({ activeKey, key: activeKey, hidden: document.hidden, focused: document.hasFocus() })) return;
      setLastReadAt((current) => {
        const next = markConversationRead(current, activeKey, activeNewestAt);
        if (next === current) return current;
        saveLastRead(next);
        return next;
      });
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [activeKey, activeNewestAt]);

  const unreadCounts = useStableRecord(useMemo(() => {
    const result: Record<string, number> = {};
    for (const key of conversationKeys) {
      result[key] = countConversationUnread({
        conversation: conversations[key],
        preview: previews[key],
        lastReadAt: lastReadAt[key],
      });
    }
    return result;
  }, [conversationKeys, lastReadAt, conversations, previews]));

  const totalUnread = useMemo(() => {
    const muted = new Set(mutedBots ?? []);
    return conversationKeys.reduce((total, key) => {
      if (key.startsWith("bot:") && muted.has(key.slice(4))) return total;
      return total + (unreadCounts[key] ?? 0);
    }, 0);
  }, [conversationKeys, mutedBots, unreadCounts]);

  useEffect(() => {
    const desktop = window.pibotDesktop;
    const android = window.pibotAndroid;
    // The desktop app titles its own window and dock.
    if (desktop !== undefined) {
      desktop.setUnread(totalUnread);
      return;
    }
    if (android !== undefined) {
      android.setUnread(totalUnread);
      return;
    }
    document.title = totalUnread > 0 ? `(${String(totalUnread)}) ${brandName}` : brandName;
    if ("setAppBadge" in navigator) {
      void (totalUnread > 0 ? navigator.setAppBadge(totalUnread) : navigator.clearAppBadge()).catch(() => undefined);
    }
  }, [totalUnread, brandName]);

  return { counts: unreadCounts, markRead };
}
