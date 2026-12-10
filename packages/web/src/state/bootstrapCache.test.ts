// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import type { BotView, RoomView } from "@pibot/protocol";
import { clearBootstrapSnapshot, loadBootstrapSnapshot, saveBootstrapSnapshot } from "./bootstrapCache.js";
import { initialChatState, initialConversationState } from "./chatReducer.js";
import type { ChatState } from "../types.js";

function bot(id: string, lastMessageAt?: number): BotView {
  return {
    id,
    name: `Bot ${id}`,
    state: "running",
    activity: { kind: "thinking", label: "思考中" },
    activeJobs: 0,
    capabilities: { computer: false, internet: false, cron: false },
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
  } as unknown as BotView;
}

function room(id: string): RoomView {
  return {
    id,
    name: `Room ${id}`,
    memberIds: ["b1"],
    adminId: "b1",
    speakingBotIds: ["b1"],
    queue: ["b1"],
    paused: false,
  };
}

describe("bootstrapCache", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("does not restore unconfirmed sends as permanently pending bubbles", () => {
    localStorage.setItem("pibot.authActive", "1");
    const state: ChatState = {
      ...initialChatState,
      bootstrapped: true,
      bots: [bot("b1")],
      conversations: {
        "bot:b1": {
          ...initialConversationState(),
          historyLoaded: true,
          messages: [
            { id: "confirmed", botId: "b1", role: "user", text: "已发送", createdAt: 1 },
            { id: "sending", botId: "b1", role: "user", text: "发送中", createdAt: 2, delivery: "sending", sendPending: true },
            { id: "queued", botId: "b1", role: "user", text: "未确认", createdAt: 3, delivery: "queued", sendPending: true },
          ],
        },
      },
    };
    saveBootstrapSnapshot(state);
    const restored = loadBootstrapSnapshot({})?.conversations["bot:b1"]?.messages;
    expect(restored?.map((message) => message.id)).toEqual(["confirmed", "sending", "queued"]);
    expect(restored?.slice(1)).toMatchObject([
      { delivery: "failed", sendPending: false },
      { delivery: "failed", sendPending: false },
    ]);
  });

  it("returns null when not marked signed in", () => {
    const state: ChatState = { ...initialChatState, bootstrapped: true, bots: [bot("b1")] };
    saveBootstrapSnapshot(state);
    expect(loadBootstrapSnapshot({})).toBeNull();
  });

  it("saves and restores normalized bots, rooms, and recent conversation tails", () => {
    localStorage.setItem("pibot.authActive", "1");
    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: `m-${i}`,
      botId: "b1",
      role: "assistant" as const,
      text: `msg-${i}`,
      createdAt: 1000 + i,
    }));
    const state: ChatState = {
      ...initialChatState,
      bootstrapped: true,
      activeBotId: "b1",
      bots: [bot("b1", 2000)],
      rooms: [room("r1")],
      previews: { "bot:b1": { text: "msg-39", time: 1039 } },
      conversations: {
        "bot:b1": {
          ...initialConversationState(),
          historyLoaded: true,
          hasMoreHistory: false,
          streamingMessageId: "m-39",
          messages,
          tools: {
            old: { id: "old", messageId: "m-0", name: "bash", status: "ok", startedAt: 1 },
            recent: { id: "recent", messageId: "m-35", name: "bash", status: "ok", startedAt: 2 },
          } as unknown as ChatState["conversations"][string]["tools"],
        },
      },
    };

    saveBootstrapSnapshot(state);
    const restored = loadBootstrapSnapshot({ activeBotId: "b1" });
    expect(restored).not.toBeNull();
    expect(restored!.bootstrapped).toBe(true);
    expect(restored!.bots[0]!.state).toBe("idle");
    expect(restored!.bots[0]!.activity).toBeNull();
    expect(restored!.rooms[0]!.speakingBotIds).toEqual([]);
    expect(restored!.rooms[0]!.queue).toEqual([]);

    const conv = restored!.conversations["bot:b1"]!;
    expect(conv.historyLoaded).toBe(true);
    // The server has not answered for these rows yet: the chat waits briefly for its page.
    expect(conv.cached).toBe(true);
    expect(conv.streamingMessageId).toBeNull();
    // Streaming message m-39 was excluded, leaving 39 confirmed; last 30 kept -> m-9..m-38
    expect(conv.messages).toHaveLength(30);
    expect(conv.messages[0]!.id).toBe("m-9");
    expect(conv.hasMoreHistory).toBe(true);
    expect(conv.tools["old"]).toBeUndefined();
    expect(conv.tools["recent"]).toBeDefined();
  });

  it("defers bootstrapped when route points to a bot missing from stale snapshot", () => {
    localStorage.setItem("pibot.authActive", "1");
    saveBootstrapSnapshot({ ...initialChatState, bootstrapped: true, bots: [bot("b1")] });

    const restored = loadBootstrapSnapshot({ activeBotId: "new-bot" });
    expect(restored).not.toBeNull();
    expect(restored!.bootstrapped).toBe(false);

    clearBootstrapSnapshot();
    expect(loadBootstrapSnapshot({})).toBeNull();
  });
});
