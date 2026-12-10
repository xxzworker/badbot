import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@pibot/protocol";
import { chatReducer, conversationPreview, initialChatState } from "../state/chatReducer.js";
import type { ChatState } from "../types.js";
import {
  countConversationUnread,
  countUnreadMessages,
  initializeLastRead,
  loadLastRead,
  markConversationRead,
  newestSeenAt,
  saveLastRead,
  type LastReadAt,
} from "./unread.js";

/**
 * qa-web-state: unread pills when a direct chat and a group chat are both live.
 *
 * The counts are computed from the same reducer state the app keeps, so the test drives real
 * event sequences instead of hand-built message arrays.
 */

const DM = "bot:bot-1";
const DM2 = "bot:bot-2";
const ROOM = "room:room-dev";

function reply(id: string, text: string, createdAt: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, botId: "bot-1", role: "assistant", text, createdAt, ...extra };
}

function roomReply(id: string, text: string, createdAt: number): ChatMessage {
  return { id, botId: "bot-2", roomId: "room-dev", role: "assistant", text, createdAt };
}

function botState(): ChatState {
  return {
    ...initialChatState,
    bots: [
      { id: "bot-1", name: "管家", state: "idle", activeJobs: 0 },
      { id: "bot-2", name: "工人", state: "idle", activeJobs: 0 },
    ],
    rooms: [
      {
        id: "room-dev",
        name: "研发群",
        memberIds: ["bot-1", "bot-2"],
        adminId: "bot-1",
        speakingBotIds: [],
        queue: [],
        paused: false,
      },
    ],
  };
}

function storage(initial?: string): {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  values: Map<string, string>;
} {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set("pibot.lastRead", initial);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

describe("two conversations with events at the same time", () => {
  it("counts each conversation on its own, without borrowing the other's replies", () => {
    let state = botState();
    const anchor: LastReadAt = { [DM]: 1000, [ROOM]: 1000, [DM2]: 1000 };
    state = chatReducer(state, { type: "message.end", botId: "bot-1", messageId: "a1", message: reply("a1", "私聊第一句", 1500) });
    state = chatReducer(state, { type: "message.end", botId: "bot-1", messageId: "a2", message: reply("a2", "私聊第二句", 1800) });
    state = chatReducer(state, { type: "message.end", botId: "bot-2", roomId: "room-dev", messageId: "r1", message: roomReply("r1", "群里一句", 2000) });
    const counts = {
      dm: countConversationUnread({ conversation: state.conversations[DM], preview: undefined, lastReadAt: anchor[DM] }),
      room: countConversationUnread({ conversation: state.conversations[ROOM], preview: undefined, lastReadAt: anchor[ROOM] }),
      otherDm: countConversationUnread({ conversation: state.conversations[DM2], preview: undefined, lastReadAt: anchor[DM2] }),
    };
    expect(counts).toEqual({ dm: 2, room: 1, otherDm: 0 });
  });

  it("keeps one unread reply unread once the same page is fetched again after a reconnect", () => {
    let state = botState();
    const anchor = 1000;
    const page = [reply("a1", "唯一的回答", 1500)];
    state = chatReducer(state, { type: "local.setHistory", botId: "bot-1", messages: page, tools: [], hasMore: false });
    const afterFirst = countConversationUnread({ conversation: state.conversations[DM], preview: undefined, lastReadAt: anchor });
    // The socket came back and loadHistory(key, true) answered with the same page.
    state = chatReducer(state, { type: "local.setHistory", botId: "bot-1", messages: page, tools: [], hasMore: false });
    const afterSecond = countConversationUnread({ conversation: state.conversations[DM], preview: undefined, lastReadAt: anchor });
    expect(afterFirst).toBe(1);
    expect(afterSecond).toBe(1);
    expect(state.conversations[DM]?.messages).toHaveLength(1);
  });

  it("does not count room notices, silent replies or a member's own turn", () => {
    let state = botState();
    const anchor = 1000;
    state = chatReducer(state, { type: "message.end", botId: "bot-1", roomId: "room-dev", messageId: "s1", message: { id: "s1", botId: "", roomId: "room-dev", role: "system", text: "已停止", createdAt: 1100 } });
    state = chatReducer(state, { type: "message.end", botId: "bot-2", roomId: "room-dev", messageId: "r1", message: roomReply("r1", "NO_REPLY", 1200) });
    state = chatReducer(state, { type: "message.end", botId: "bot-1", roomId: "room-dev", messageId: "r2", message: roomReply("r2", "   ", 1300) });
    expect(countConversationUnread({ conversation: state.conversations[ROOM], preview: undefined, lastReadAt: anchor })).toBe(0);
    // A reply that is only an image is a real answer.
    state = chatReducer(state, {
      type: "message.end",
      botId: "bot-2",
      roomId: "room-dev",
      messageId: "r3",
      message: { ...roomReply("r3", "", 1400), attachments: [{ kind: "image", url: "/m/1.png" }] },
    });
    expect(countConversationUnread({ conversation: state.conversations[ROOM], preview: undefined, lastReadAt: anchor })).toBe(1);
  });

  it("leaves a reply that is still being written unread until it lands", () => {
    let state = botState();
    const anchor: LastReadAt = { [DM]: 1000 };
    state = chatReducer(state, { type: "message.start", message: { id: "a1", botId: "bot-1", role: "assistant", text: "", createdAt: 1500 } });
    state = chatReducer(state, { type: "message.delta", botId: "bot-1", messageId: "a1", textDelta: "写到一半" });
    const streaming = state.conversations[DM];
    expect(streaming?.streamingMessageId).toBe("a1");
    // The owner is looking at it: the read anchor must not move past a half-written reply.
    const seen = newestSeenAt(streaming!);
    expect(seen).toBeNull();
    const anchorWhileStreaming = markConversationRead(anchor, DM, seen ?? 0);
    expect(anchorWhileStreaming[DM]).toBe(1000);
    // Reading the chat later, after the reply has landed, clears the pill.
    state = chatReducer(state, { type: "message.end", botId: "bot-1", messageId: "a1", message: reply("a1", "写完了。", 1500) });
    const landed = state.conversations[DM];
    const readAnchor = markConversationRead(anchor, DM, newestSeenAt(landed!) ?? 0);
    expect(countConversationUnread({ conversation: landed, preview: undefined, lastReadAt: readAnchor[DM] })).toBe(0);
  });

  it("keeps previews per conversation, so a live room line does not mark a direct chat unread", () => {
    let state = botState();
    state = chatReducer(state, {
      type: "local.setPreviews",
      previews: [
        { botId: "bot-1", text: "私聊最后一句", at: 1000 },
        { roomId: "room-dev", text: "群里最后一句", at: 2000 },
      ],
    });
    expect(conversationPreview(state, DM)).toEqual({ text: "私聊最后一句", time: 1000 });
    expect(conversationPreview(state, ROOM)).toEqual({ text: "群里最后一句", time: 2000 });
    const anchor: LastReadAt = { [DM]: 1000, [ROOM]: 1000 };
    expect(countConversationUnread({ conversation: undefined, preview: state.previews[DM], lastReadAt: anchor[DM] })).toBe(0);
    expect(countConversationUnread({ conversation: undefined, preview: state.previews[ROOM], lastReadAt: anchor[ROOM] })).toBe(1);
    // An empty (not yet loaded) conversation still reads from the preview.
    state = chatReducer(state, { type: "local.selectRoom", roomId: "room-dev" });
    expect(countConversationUnread({ conversation: state.conversations[ROOM], preview: state.previews[ROOM], lastReadAt: anchor[ROOM] })).toBe(1);
  });

  it("clearing one conversation leaves the other conversation's anchor alone", () => {
    let state = botState();
    state = chatReducer(state, { type: "message.end", botId: "bot-1", messageId: "a1", message: reply("a1", "私聊回答", 1500) });
    state = chatReducer(state, { type: "message.end", botId: "bot-2", roomId: "room-dev", messageId: "r1", message: roomReply("r1", "群里回答", 1600) });
    const anchors: LastReadAt = { [DM]: 1000, [ROOM]: 1000 };
    const reset = chatReducer(state, { type: "chat.reset", botId: "bot-1" });
    expect(reset.conversations[DM]?.messages).toEqual([]);
    expect(reset.conversations[ROOM]?.messages).toHaveLength(1);
    // The reset chat has nothing left to be unread; the room keeps its pill.
    expect(countConversationUnread({ conversation: reset.conversations[DM], preview: undefined, lastReadAt: anchors[DM] })).toBe(0);
    expect(countConversationUnread({ conversation: reset.conversations[ROOM], preview: undefined, lastReadAt: anchors[ROOM] })).toBe(1);
  });

  it("counts nothing when the owner never looked at the conversation before the first run", () => {
    const messages = [reply("a1", "开场白", 1500)];
    expect(countUnreadMessages(messages, undefined)).toBe(0);
    const seeded = initializeLastRead({}, { [DM]: 2000, [ROOM]: 2000 });
    expect(seeded).toEqual({ [DM]: 2000, [ROOM]: 2000 });
  });
});

describe("the stored read anchors", () => {
  it("ignores junk written by an older build instead of throwing", () => {
    expect(loadLastRead(storage('{"bot:a": 10, "bot:b": "20", "bot:c": -1, "room:r": null}'))).toEqual({ "bot:a": 10 });
    expect(loadLastRead(storage("[]"))).toEqual({});
    expect(loadLastRead(storage("null"))).toEqual({});
    expect(loadLastRead(storage("not json"))).toEqual({});
    expect(loadLastRead(undefined)).toEqual({});
  });

  it("never moves an anchor backwards, and never overwrites one on upgrade", () => {
    expect(markConversationRead({ [ROOM]: 50 }, ROOM, 49)).toEqual({ [ROOM]: 50 });
    expect(markConversationRead({ [ROOM]: 50 }, ROOM, Number.NaN)).toEqual({ [ROOM]: 50 });
    expect(initializeLastRead({ [ROOM]: 10 }, { [ROOM]: 99, [DM]: 5 })).toEqual({ [ROOM]: 10, [DM]: 5 });
  });

  it("round-trips through storage and survives a storage that refuses to write", () => {
    const store = storage();
    saveLastRead({ [DM]: 42, [ROOM]: 7 }, store);
    expect(loadLastRead(store)).toEqual({ [DM]: 42, [ROOM]: 7 });
    const broken = {
      getItem: (): string | null => null,
      setItem: (): void => {
        throw new Error("QuotaExceeded");
      },
    };
    expect(() => saveLastRead({ [DM]: 1 }, broken)).not.toThrow();
  });
});
