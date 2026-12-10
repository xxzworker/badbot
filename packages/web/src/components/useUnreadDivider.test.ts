import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../types.js";
import { unreadDividerRowKey } from "./useUnreadDivider.js";

function msg(id: string, role: ChatMessage["role"] = "assistant", clientId?: string): ChatMessage {
  return { id, botId: "b", role, text: id, createdAt: 0, ...(clientId ? { clientId } : {}) };
}

describe("unreadDividerRowKey", () => {
  const messages = [msg("a", "user"), msg("b"), msg("c"), msg("d")];

  it("is null without an anchor", () => {
    expect(unreadDividerRowKey(null, messages, ["a", "b", "c", "d"])).toBeNull();
  });

  it("sits above the anchored row", () => {
    expect(unreadDividerRowKey("c", messages, ["a", "b", "c", "d"])).toBe("c");
  });

  it("moves to the next visible row when the anchored message is hidden", () => {
    // "c" was a tool-only / NO_REPLY turn that bot mode doesn't show
    expect(unreadDividerRowKey("c", messages, ["a", "b", "d"])).toBe("d");
  });

  it("is null when nothing at or after the anchor is visible", () => {
    expect(unreadDividerRowKey("d", messages, ["a", "b", "c"])).toBeNull();
  });

  it("matches rows by clientId so an optimistic send keeps its place", () => {
    const withClient = [msg("srv-1", "user", "local-1"), msg("x")];
    expect(unreadDividerRowKey("local-1", withClient, ["local-1", "x"])).toBe("local-1");
  });
});
