import { describe, expect, it } from "vitest";
import { isPrintableComposeKey, nextChatConversation, type ChatKeyboardConversation } from "./useChatKeyboard.js";

const conversations: ChatKeyboardConversation[] = [
  { kind: "bot", id: "first" },
  { kind: "room", id: "room" },
  { kind: "bot", id: "last" },
];

describe("chat keyboard navigation", () => {
  it("moves in sidebar order and wraps in both directions", () => {
    expect(nextChatConversation(conversations, "bot:first", "next")).toEqual({ kind: "room", id: "room" });
    expect(nextChatConversation(conversations, "bot:last", "next")).toEqual({ kind: "bot", id: "first" });
    expect(nextChatConversation(conversations, "bot:first", "previous")).toEqual({ kind: "bot", id: "last" });
    expect(nextChatConversation(conversations, "room:room", "previous")).toEqual({ kind: "bot", id: "first" });
    expect(nextChatConversation([], null, "next")).toBeNull();
  });

  it("accepts only unmodified printable keys for type-to-compose", () => {
    const base = { ctrlKey: false, metaKey: false, altKey: false, isComposing: false };
    expect(isPrintableComposeKey({ ...base, key: "a" })).toBe(true);
    expect(isPrintableComposeKey({ ...base, key: " " })).toBe(true);
    expect(isPrintableComposeKey({ ...base, key: "Enter" })).toBe(false);
    expect(isPrintableComposeKey({ ...base, key: "ArrowDown" })).toBe(false);
    expect(isPrintableComposeKey({ ...base, key: "a", ctrlKey: true })).toBe(false);
    expect(isPrintableComposeKey({ ...base, key: "a", metaKey: true })).toBe(false);
    expect(isPrintableComposeKey({ ...base, key: "a", altKey: true })).toBe(false);
    expect(isPrintableComposeKey({ ...base, key: "a", isComposing: true })).toBe(false);
  });
});
