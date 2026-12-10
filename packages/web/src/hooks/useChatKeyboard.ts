import { useEffect, useMemo, useRef } from "react";
import type { BotId, BotView, RoomId, RoomView } from "@pibot/protocol";
import { sidebarOrder } from "../components/BotSidebar.js";
import type { SidebarPreview } from "../types.js";

export interface ChatKeyboardConversation {
  kind: "bot" | "room";
  id: string;
}

export type ChatNavigationDirection = "next" | "previous";

/** Return the conversation at the next wrapped position, or null for an empty list. */
export function nextChatConversation(
  conversations: readonly ChatKeyboardConversation[],
  currentKey: string | null,
  direction: ChatNavigationDirection,
): ChatKeyboardConversation | null {
  if (conversations.length === 0) return null;
  const currentIndex = currentKey === null ? -1 : conversations.findIndex((item) => `${item.kind}:${item.id}` === currentKey);
  const step = direction === "next" ? 1 : -1;
  const start = currentIndex === -1 ? (direction === "next" ? 0 : conversations.length - 1) : currentIndex + step;
  const index = (start + conversations.length) % conversations.length;
  return conversations[index] ?? null;
}

/** A key with one printable character and no shortcut modifier can start composing. */
export function isPrintableComposeKey(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing">): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing;
}

function conversationKey(conversation: ChatKeyboardConversation | null): string | null {
  return conversation === null ? null : `${conversation.kind}:${conversation.id}`;
}

/** True while a layer that owns focus and Escape is open (a dialog, a menu, the lightbox). */
export function hasBlockingOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector(
    [
      "dialog[open]",
      "[role='dialog']",
      "[role='menu']",
      "[role='listbox']",
      ".settings-modal-overlay",
      ".search-palette-modal",
      ".lightbox-overlay",
      ".mcp-server-menu",
    ].join(", "),
  ) !== null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable]") !== null;
}

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("button, [role='button']") !== null;
}

interface UseChatKeyboardOptions {
  bots: readonly BotView[];
  rooms: readonly RoomView[];
  lastMessages?: Readonly<Record<BotId, SidebarPreview>>;
  lastRoomMessages?: Readonly<Record<RoomId, SidebarPreview>>;
  activeBotId: BotId | null;
  activeRoomId: RoomId | null;
  disabled: boolean;
  onSelectBot: (botId: BotId) => void;
  onSelectRoom: (roomId: RoomId) => void;
}

/** Keyboard navigation for the chat list and the current conversation composer. */
export function useChatKeyboard({
  bots,
  rooms,
  lastMessages,
  lastRoomMessages,
  activeBotId,
  activeRoomId,
  disabled,
  onSelectBot,
  onSelectRoom,
}: UseChatKeyboardOptions): void {
  const conversations = useMemo<ChatKeyboardConversation[]>(() => {
    return sidebarOrder(bots, rooms, lastMessages, lastRoomMessages).map((chat) =>
      chat.kind === "bot"
        ? { kind: "bot" as const, id: chat.bot.id }
        : { kind: "room" as const, id: chat.room.id },
    );
  }, [bots, rooms, lastMessages, lastRoomMessages]);

  const onSelectBotRef = useRef(onSelectBot);
  const onSelectRoomRef = useRef(onSelectRoom);
  onSelectBotRef.current = onSelectBot;
  onSelectRoomRef.current = onSelectRoom;

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (disabled || event.defaultPrevented || hasBlockingOverlay()) return;

      let direction: ChatNavigationDirection | null = null;
      if (event.ctrlKey && event.key === "Tab" && !event.metaKey && !event.altKey) {
        direction = event.shiftKey ? "previous" : "next";
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === "ArrowDown") direction = "next";
        if (event.key === "ArrowUp") direction = "previous";
      }

      if (direction !== null) {
        const active = activeRoomId !== null
          ? { kind: "room" as const, id: activeRoomId }
          : activeBotId !== null
            ? { kind: "bot" as const, id: activeBotId }
            : null;
        const next = nextChatConversation(conversations, conversationKey(active), direction);
        if (next === null) return;
        event.preventDefault();
        if (next.kind === "room") onSelectRoomRef.current(next.id);
        else onSelectBotRef.current(next.id);
        return;
      }

      if (!isPrintableComposeKey(event) || isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      // Space on a focused button activates it; leave that native behavior intact.
      if (event.key === " " && isButtonTarget(event.target)) return;
      const composer = document.querySelector<HTMLTextAreaElement>("textarea.composer-textarea");
      if (!composer || composer.disabled) return;
      composer.focus();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeBotId, activeRoomId, conversations, disabled]);
}
