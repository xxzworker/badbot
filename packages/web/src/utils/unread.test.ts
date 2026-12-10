import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@pibot/protocol";
import {
  countConversationUnread,
  countUnreadMessages,
  formatUnreadCount,
  initializeLastRead,
  loadLastRead,
  markConversationRead,
  newestSeenAt,
  saveLastRead,
  shouldMarkRead,
} from "./unread.js";

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "m1", botId: "main", role: "assistant", text: "好的", createdAt: 10, ...overrides };
}

describe("unread counting", () => {
  it("counts only non-empty assistant replies after the read anchor", () => {
    expect(
      countUnreadMessages(
        [
          message({ id: "old", createdAt: 9 }),
          message({ id: "user", role: "user", createdAt: 11 }),
          message({ id: "empty", text: "  ", createdAt: 12 }),
          message({ id: "silent", text: "NO_REPLY", createdAt: 13 }),
          message({ id: "new", createdAt: 14 }),
        ],
        10,
      ),
    ).toBe(1);
  });

  it("treats a missing read anchor as first-run read", () => {
    expect(countUnreadMessages([message()], undefined)).toBe(0);
    expect(initializeLastRead({}, { "bot:main": 10 })).toEqual({ "bot:main": 10 });
  });

  it("falls back to the preview before history loads", () => {
    expect(
      countConversationUnread({
        conversation: undefined,
        preview: { text: "新回复", time: 20 },
        lastReadAt: 10,
      }),
    ).toBe(1);
    expect(
      countConversationUnread({
        conversation: undefined,
        preview: { text: "新回复", time: 10 },
        lastReadAt: 10,
      }),
    ).toBe(0);
  });

  it("caps the visible count and advances read anchors", () => {
    expect(formatUnreadCount(100)).toBe("99+");
    expect(formatUnreadCount(99)).toBe("99");
    const next = markConversationRead({ "bot:main": 10 }, "bot:main", 20);
    expect(next).toEqual({ "bot:main": 20 });
    expect(markConversationRead(next, "bot:main", 19)).toBe(next);
  });
});

describe("unread storage and visibility", () => {
  it("round-trips one JSON object", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    saveLastRead({ "bot:main": 42 }, storage);
    expect(loadLastRead(storage)).toEqual({ "bot:main": 42 });
  });

  it("marks only the open conversation while visible and focused", () => {
    expect(shouldMarkRead({ activeKey: "bot:main", key: "bot:main", hidden: false, focused: true })).toBe(true);
    expect(shouldMarkRead({ activeKey: "bot:main", key: "bot:main", hidden: true, focused: true })).toBe(false);
    expect(shouldMarkRead({ activeKey: "bot:other", key: "bot:main", hidden: false, focused: true })).toBe(false);
  });

  it("does not count a reply still being written as seen", () => {
    const messages = [
      { id: "u", botId: "b", role: "user" as const, text: "问", createdAt: 10 },
      { id: "a", botId: "b", role: "assistant" as const, text: "写到一半", createdAt: 11 },
    ];
    expect(newestSeenAt({ messages, streamingMessageId: "a" })).toBe(10);
    expect(newestSeenAt({ messages, streamingMessageId: null })).toBe(11);
    expect(newestSeenAt({ messages: [{ ...messages[1]!, text: "" }], streamingMessageId: null })).toBeNull();
  });
});
