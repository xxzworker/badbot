import { describe, expect, it } from "vitest";
import type { BotView, ChatMessage as ProtocolChatMessage, RoomView, ToolCallView } from "@pibot/protocol";
import { chatReducer, initialChatState } from "./chatReducer.js";
import type { ChatMessage, ChatState, ConversationState } from "../types.js";

/**
 * qa-web-state: state logic under hostile event delivery.
 *
 * The server sends events in order on one socket, but the client also has to survive a socket
 * that dropped (events lost, history re-fetched), a frame delivered twice, and two conversations
 * moving at the same time. Each test below names a bug found in the code as it stood; the comment
 * above it says what broke and how it is fixed now. They are plain tests so a regression fails CI.
 */

const BOT = "bot-1";
const ROOM = "room-dev";

function conversation(messages: ChatMessage[], extra: Partial<ConversationState> = {}): ConversationState {
  return {
    messages,
    tools: {},
    streamingMessageId: null,
    draft: "",
    historyLoaded: true,
    hasMoreHistory: false,
    loadingEarlier: false,
    ...extra,
  };
}

function stateWith(
  conversations: Record<string, ConversationState>,
  extra: Partial<ChatState> = {},
): ChatState {
  return { ...initialChatState, conversations, ...extra };
}

function bot(): BotView {
  return { id: BOT, name: "管家", state: "running", activeJobs: 0 };
}

function room(extra: Partial<RoomView> = {}): RoomView {
  return {
    id: ROOM,
    name: "研发群",
    memberIds: [BOT, "bot-2"],
    adminId: BOT,
    speakingBotIds: [],
    queue: [],
    paused: false,
    ...extra,
  };
}

function user(id: string, text: string, createdAt: number, extra: Partial<ProtocolChatMessage> = {}): ProtocolChatMessage {
  return { id, botId: BOT, role: "user", text, createdAt, ...extra };
}

function reply(id: string, text: string, createdAt: number, extra: Partial<ProtocolChatMessage> = {}): ProtocolChatMessage {
  return { id, botId: BOT, role: "assistant", text, createdAt, ...extra };
}

function roomReply(id: string, text: string, createdAt: number): ProtocolChatMessage {
  return { id, botId: BOT, roomId: ROOM, role: "assistant", text, createdAt };
}

function tool(id: string, status: ToolCallView["status"], extra: Partial<ToolCallView> = {}): ToolCallView {
  return {
    id,
    botId: BOT,
    messageId: "a1",
    name: "bash",
    class: "activity",
    summary: "bash: pnpm test",
    status,
    startedAt: 1,
    ...extra,
  };
}

const messagesOf = (state: ChatState, key: string): readonly ChatMessage[] => state.conversations[key]?.messages ?? [];const idsOf = (state: ChatState, key: string): string[] => messagesOf(state, key).map((m) => m.id);

describe("events that arrive twice, out of order, or not at all", () => {
  it("keeps one row when message.start for the same message arrives twice", () => {
    const start = { type: "message.start" as const, message: reply("a1", "", 10) };
    let state = chatReducer(initialChatState, start);
    state = chatReducer(state, start);
    expect(idsOf(state, `bot:${BOT}`)).toEqual(["a1"]);
  });

  it("keeps one row and the full text when message.end arrives twice", () => {
    const end = { type: "message.end" as const, botId: BOT, messageId: "a1", message: reply("a1", "共 4 个测试通过。", 10) };
    let state = chatReducer(initialChatState, end);
    state = chatReducer(state, end);
    expect(idsOf(state, `bot:${BOT}`)).toEqual(["a1"]);
    expect(messagesOf(state, `bot:${BOT}`)[0]?.text).toBe("共 4 个测试通过。");
    expect(state.conversations[`bot:${BOT}`]?.streamingMessageId).toBeNull();
  });

  it("keeps one row when the same tool.update arrives twice", () => {
    const update = { type: "tool.update" as const, tool: tool("t1", "ok", { endedAt: 2 }) };
    let state = chatReducer(initialChatState, update);
    state = chatReducer(state, update);
    expect(Object.keys(state.conversations[`bot:${BOT}`]?.tools ?? {})).toEqual(["t1"]);
  });

  it("completes a reply whose message.start was never seen", () => {
    let state = chatReducer(initialChatState, { type: "message.delta", botId: BOT, messageId: "a1", textDelta: "前半段" });
    state = chatReducer(state, {
      type: "message.end",
      botId: BOT,
      messageId: "a1",
      message: reply("a1", "前半段，后半段。", 10),
    });
    expect(idsOf(state, `bot:${BOT}`)).toEqual(["a1"]);
    expect(messagesOf(state, `bot:${BOT}`)[0]?.text).toBe("前半段，后半段。");
  });

  it("replaces an optimistic send with its echo once, even when the echo matches by clientId", () => {
    const optimistic = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: BOT,
      text: "在吗",
      clientId: "client-1",
    });
    const echoed = { ...user("u-server", "在吗", 5000, { clientId: "client-1" }) };
    let state = chatReducer(optimistic, { type: "message.start", message: echoed });
    state = chatReducer(state, { type: "message.start", message: echoed });
    expect(idsOf(state, `bot:${BOT}`)).toEqual(["u-server"]);
  });

  // BUG 1 (packages/web/src/state/reducers/messages.ts:109-124, upsertMessage at :14-30):
  // a start/echo frame replaces the row with the incoming object, so the text already streamed
  // into that row is thrown away when the incoming text is empty. A repeated start, or a delta
  // that beat its start, blanks the bubble until the next delta or the end frame.
  // Fix: in reduceMessageStart, when the existing row is an assistant row with the same id and
  // the incoming text/thinking is empty, keep the accumulated text/thinking (merge, do not replace).
  it("keeps the text already streamed when message.start arrives after a delta", () => {
    let state = chatReducer(initialChatState, { type: "message.delta", botId: BOT, messageId: "a1", textDelta: "第一段。" });
    state = chatReducer(state, { type: "message.start", message: reply("a1", "", 10) });
    expect(messagesOf(state, `bot:${BOT}`)[0]?.text).toBe("第一段。");
  });

  // BUG 2 (packages/web/src/state/reducers/messages.ts:161-179): reduceMessageEnd clears
  // streamingMessageId, but a late message.delta for the same id appends to the finished text and
  // sets streamingMessageId again. In "bot" display mode a streaming row is rendered with
  // settledText(), so the last paragraph of that finished reply stays hidden until another end.
  // Fix: ignore deltas whose message id already has an end (or only re-open streaming when the
  // row has no final text yet).
  it("ignores a message.delta that arrives after message.end", () => {
    let state = chatReducer(initialChatState, {
      type: "message.end",
      botId: BOT,
      messageId: "a1",
      message: reply("a1", "第一段。\n\n第二段。", 10),
    });
    state = chatReducer(state, { type: "message.delta", botId: BOT, messageId: "a1", textDelta: "重复的一帧" });
    expect(messagesOf(state, `bot:${BOT}`)[0]?.text).toBe("第一段。\n\n第二段。");
    expect(state.conversations[`bot:${BOT}`]?.streamingMessageId).toBeNull();
  });

  // BUG 3 (packages/web/src/state/reducers/messages.ts:180-190): tool.update merges whatever
  // arrives, so a "running" frame that lands after the "ok" frame turns a finished tool back into
  // a running one. runningTool() then shows "正在操作电脑…" for a step that is over.
  // Fix: never move a tool out of a terminal status (ok/error/cancelled).
  it("does not show a finished tool as running again when a late running update arrives", () => {
    let state = chatReducer(initialChatState, { type: "tool.update", tool: tool("t1", "ok", { endedAt: 9 }) });
    state = chatReducer(state, { type: "tool.update", tool: tool("t1", "running") });
    expect(state.conversations[`bot:${BOT}`]?.tools["t1"]?.status).toBe("ok");
  });

  // BUG 4 (packages/web/src/state/reducers/messages.ts:192-205): message.delivery writes the
  // incoming state unconditionally, so a "queued" frame arriving after "delivered" moves the row
  // back to 排队中 for good. Fix: treat the delivery column as monotonic
  // (queued -> delivered only), like reduceUpdateMessageDelivery does for the local ack.
  it("does not move a delivered row back to queued when a late queued frame arrives", () => {
    let state = chatReducer(initialChatState, {
      type: "local.appendUserMessage",
      botId: BOT,
      text: "在吗",
      clientId: "client-1",
      delivery: "queued",
    });
    const rowId = messagesOf(state, `bot:${BOT}`)[0]?.id ?? "";
    state = chatReducer(state, { type: "message.delivery", botId: BOT, messageId: rowId, state: "delivered" });
    state = chatReducer(state, { type: "message.delivery", botId: BOT, messageId: rowId, state: "queued" });
    expect(messagesOf(state, `bot:${BOT}`)[0]?.delivery).toBe("delivered");
  });
});

describe("reconnect: the first page merged into what is already on screen", () => {
  it("marks an inbox row delivered when the transcript confirms it after reconnect", () => {
    const queued: ChatMessage = {
      ...user("inbox-1", "插话", 3000, { clientId: "client-1" }),
      delivery: "queued",
    };
    const state = stateWith({ [`bot:${BOT}`]: conversation([queued]) });
    const next = chatReducer(state, {
      type: "local.setHistory",
      botId: BOT,
      messages: [user("entry-1", "插话", 3100, { clientId: "client-1" })],
      tools: [],
      hasMore: false,
    });
    expect(messagesOf(next, `bot:${BOT}`)).toHaveLength(1);
    expect(messagesOf(next, `bot:${BOT}`)[0]?.delivery).toBe("delivered");
  });

  const live = [
    user("u1", "旧问题", 1000),
    reply("a1", "旧回答", 2000),
    user("u2", "刚发的", 3000),
    reply("a2", "还在写…", 4000),
  ];

  it("replaces the live copies inside the page span and keeps the reply still streaming", () => {
    const state = stateWith({ [`bot:${BOT}`]: conversation(live, { streamingMessageId: "a2" }) });
    const page = [user("u1", "旧问题", 1000), reply("a1", "旧回答", 2000), user("u2", "刚发的", 3000)];
    const next = chatReducer(state, { type: "local.setHistory", botId: BOT, messages: page, tools: [], hasMore: false });
    expect(idsOf(next, `bot:${BOT}`)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(next.conversations[`bot:${BOT}`]?.streamingMessageId).toBe("a2");
  });

  it("keeps a live message newer than the page the server sent", () => {
    const state = stateWith({ [`bot:${BOT}`]: conversation([reply("a2", "刚到的回答", 5000)]) });
    const next = chatReducer(state, {
      type: "local.setHistory",
      botId: BOT,
      messages: [user("u1", "旧问题", 1000)],
      tools: [],
      hasMore: false,
    });
    expect(idsOf(next, `bot:${BOT}`)).toEqual(["u1", "a2"]);
  });

  it("keeps an unconfirmed send the page does not have yet, and only one copy of it", () => {
    const sending: ChatMessage = {
      ...user("optimistic-1", "在吗", 3000, { clientId: "client-1" }),
      delivery: "sending",
    };
    const state = stateWith({ [`bot:${BOT}`]: conversation([sending]) });
    const next = chatReducer(state, {
      type: "local.setHistory",
      botId: BOT,
      messages: [user("u1", "旧问题", 1000)],
      tools: [],
      hasMore: false,
    });
    expect(idsOf(next, `bot:${BOT}`)).toEqual(["u1", "optimistic-1"]);
  });

  it("clears the streaming row once the page carries its finished copy", () => {
    const state = stateWith({ [`bot:${BOT}`]: conversation([reply("a1", "写到一半", 2000)], { streamingMessageId: "a1" }) });
    const next = chatReducer(state, {
      type: "local.setHistory",
      botId: BOT,
      messages: [reply("a1", "写完了。", 2000)],
      tools: [],
      hasMore: false,
    });
    expect(messagesOf(next, `bot:${BOT}`)).toHaveLength(1);
    expect(messagesOf(next, `bot:${BOT}`)[0]?.text).toBe("写完了。");
    expect(next.conversations[`bot:${BOT}`]?.streamingMessageId).toBeNull();
  });

  it("does not duplicate an older page merged while the same messages are already loaded", () => {
    const state = stateWith({ [`bot:${BOT}`]: conversation([reply("a2", "回答", 2000), user("u3", "追问", 3000)]) });
    const older = [user("u1", "更早的问题", 500), reply("a1", "更早的回答", 1000), reply("a2", "回答", 2000)];
    const next = chatReducer(state, { type: "local.mergeHistory", botId: BOT, messages: older, tools: [], hasMore: true });
    expect(idsOf(next, `bot:${BOT}`)).toEqual(["u1", "a1", "a2", "u3"]);
  });

  // BUG 5 (packages/web/src/state/reducers/messages.ts:54-70 withoutPageSpan returns `existing`
  // when the page is empty, and reduceSetHistory then merges nothing): a first page that comes
  // back empty is never allowed to clear the transcript. Reachable whenever the server-side
  // transcript was reset while this tab was offline or disconnected — the tab reconnects,
  // loadHistory(key, true) re-fetches the first page, and the old conversation stays on screen
  // (a chat.reset broadcast is not replayed to a socket that was down).
  // Fix: on a first page (setHistory/setRoomHistory), when the page is empty drop every row that
  // is not an unconfirmed local send or the streaming reply, and still set historyLoaded.
  it("clears a stale transcript when the re-fetched first page is empty", () => {
    const state = stateWith({ [`bot:${BOT}`]: conversation([user("u1", "旧问题", 1000), reply("a1", "旧回答", 2000)]) });
    const next = chatReducer(state, { type: "local.setHistory", botId: BOT, messages: [], tools: [], hasMore: false });
    expect(idsOf(next, `bot:${BOT}`)).toEqual([]);
  });

  // Same bug through the room path (packages/web/src/state/reducers/rooms.ts:112-133):
  // local.setRoomHistory merges the page into the loaded messages instead of letting an empty
  // first page replace them.
  it("clears a stale room transcript when the re-fetched room history is empty", () => {
    const state = stateWith({ [`room:${ROOM}`]: conversation([roomReply("r1", "群里旧话", 2000)]) });
    const next = chatReducer(state, { type: "local.setRoomHistory", roomId: ROOM, messages: [], tools: [], hasMore: false });
    expect(idsOf(next, `room:${ROOM}`)).toEqual([]);
  });
});

describe("a direct chat and a group chat moving at the same time", () => {
  it("keeps a room turn out of the bot's direct chat", () => {
    let state: ChatState = stateWith(
      { [`bot:${BOT}`]: conversation([user("u1", "私聊问题", 500), reply("a1", "私聊回答", 900)]) },
      { bots: [bot()], rooms: [room({ speakingBotIds: [BOT] })] },
    );
    state = chatReducer(state, { type: "message.start", message: roomReply("rm1", "", 1000) });
    state = chatReducer(state, { type: "message.delta", botId: BOT, roomId: ROOM, messageId: "rm1", textDelta: "群里第一句" });
    state = chatReducer(state, { type: "tool.update", tool: tool("rt1", "running", { roomId: ROOM, messageId: "rm1" }) });
    expect(idsOf(state, `bot:${BOT}`)).toEqual(["u1", "a1"]);
    expect(state.conversations[`bot:${BOT}`]?.streamingMessageId).toBeNull();
    expect(state.conversations[`bot:${BOT}`]?.tools).toEqual({});
    expect(messagesOf(state, `room:${ROOM}`)[0]?.text).toBe("群里第一句");
    expect(state.rooms[0]?.lastMessageAt).toBe(1000);
  });

  it("keeps the direct chat's streaming row open when only the room turn went idle", () => {
    let state: ChatState = stateWith(
      {
        [`bot:${BOT}`]: conversation([reply("a1", "私聊还在写", 1000)], { streamingMessageId: "a1" }),
        [`room:${ROOM}`]: conversation([roomReply("rm1", "群里写", 900)], { streamingMessageId: "rm1" }),
      },
      { bots: [bot()], rooms: [room({ speakingBotIds: [BOT] })] },
    );
    state = chatReducer(state, { type: "turn.state", botId: BOT, roomId: ROOM, state: "idle" });
    expect(state.conversations[`room:${ROOM}`]?.streamingMessageId).toBeNull();
    expect(state.conversations[`bot:${BOT}`]?.streamingMessageId).toBe("a1");
    expect(state.presence[`room:${ROOM}`]?.kind).toBe("idle");
    expect(state.presence[`bot:${BOT}`]).toBeUndefined();
  });

  it("keeps drafts, previews and unread sources per conversation", () => {
    let state: ChatState = { ...initialChatState, bots: [bot()], rooms: [room()] };
    state = chatReducer(state, { type: "local.setDraft", botId: BOT, draft: "私聊草稿" });
    state = chatReducer(state, { type: "local.setRoomDraft", roomId: ROOM, draft: "群草稿" });
    state = chatReducer(state, { type: "message.end", botId: BOT, messageId: "a1", message: reply("a1", "私聊回答", 2000) });
    state = chatReducer(state, { type: "message.end", botId: BOT, roomId: ROOM, messageId: "rm1", message: roomReply("rm1", "群里回答", 3000) });
    state = chatReducer(state, {
      type: "local.setPreviews",
      previews: [
        { botId: BOT, text: "私聊回答", at: 2000 },
        { roomId: ROOM, text: "群里回答", at: 3000 },
      ],
    });
    expect(state.conversations[`bot:${BOT}`]?.draft).toBe("私聊草稿");
    expect(state.conversations[`room:${ROOM}`]?.draft).toBe("群草稿");
    expect(state.previews[`bot:${BOT}`]).toEqual({ text: "私聊回答", time: 2000 });
    expect(state.previews[`room:${ROOM}`]).toEqual({ text: "群里回答", time: 3000 });
  });

  // BUG 6 (packages/web/src/types.ts:34-56, packages/web/src/state/reducers/cards.ts):
  // approval.request / ask.request / secret.request all carry an optional roomId, but
  // ApprovalItem / AskItem / SecretRequestItem store only the botId, and the reducers drop the
  // roomId. The two screens then filter what they cannot tell apart: App.tsx:774-780 lists every
  // approval of a room member inside the room, and App.tsx:723-730 lists every approval of the
  // bot inside its direct chat. A card opened by a group turn therefore also appears in the
  // bot's direct chat, and a direct-chat card appears in every room that bot is in.
  // Fix: keep roomId on the three card items and filter with `roomId === activeRoomId` in a room
  // and `roomId === undefined` in a direct chat.
  it("keeps which conversation a card belongs to", () => {
    const state = chatReducer(initialChatState, {
      type: "approval.request",
      approvalId: "ap1",
      botId: BOT,
      command: "pnpm test",
      reason: "跑测试",
      roomId: ROOM,
    });
    expect(state.approvals["ap1"]).toHaveProperty("roomId", ROOM);
  });
});

describe("cards after another device answered, a stop, or the room is gone", () => {
  const withApproval = (): ChatState =>
    chatReducer(initialChatState, {
      type: "approval.request",
      approvalId: "ap1",
      botId: BOT,
      command: "pnpm test",
      reason: "跑测试",
    });

  const withAsk = (state: ChatState): ChatState =>
    chatReducer(state, { type: "ask.request", askId: "ask1", botId: BOT, question: "选哪个", options: ["一", "二"] });

  const withSecret = (state: ChatState): ChatState =>
    chatReducer(state, { type: "secret.request", secretId: "sec1", botId: BOT, keyName: "OPENAI_API_KEY" });

  it("a card answered on another device is marked, not removed, so the row keeps its answer", () => {
    let state = withAsk(withApproval());
    state = chatReducer(state, { type: "approval.resolved", approvalId: "ap1", decision: "allow" });
    state = chatReducer(state, { type: "ask.resolved", askId: "ask1", decision: "answered", answer: "一" });
    expect(state.approvals["ap1"]?.resolvedDecision).toBe("allow");
    expect(state.asks["ask1"]).toBeUndefined();
  });

  it("ignores a resolution for a card this tab never showed", () => {
    const state = chatReducer(initialChatState, { type: "approval.resolved", approvalId: "gone", decision: "deny" });
    expect(state).toBe(initialChatState);
  });

  it("drops the card this tab dismissed locally and never brings it back", () => {
    let state = chatReducer(withApproval(), { type: "local.dismissApproval", approvalId: "ap1" });
    state = chatReducer(state, { type: "approval.resolved", approvalId: "ap1", decision: "timeout" });
    expect(state.approvals).toEqual({});
  });

  it("dropping a stop (chat.reset) removes the approval and the ask of that turn", () => {
    const state = chatReducer(withAsk(withApproval()), { type: "chat.reset", botId: BOT });
    expect(state.approvals).toEqual({});
    expect(state.asks).toEqual({});
  });

  // BUG 7 (packages/web/src/state/reducers/conversation.ts:148-186 reduceChatReset): a reset
  // clears plans, silent turns, approvals and asks, but not secretRequests, so a stopped turn
  // leaves its key input card at the foot of the chat for good (ChatArea still counts it as
  // waitingForOwner). Fix: delete the bot's secretRequests in reduceChatReset too, exactly like
  // approvals and asks.
  it("dropping a stop also removes the secret card of that turn", () => {
    const state = chatReducer(withSecret(withAsk(withApproval())), { type: "chat.reset", botId: BOT });
    expect(state.secretRequests).toEqual({});
  });

  // BUG 8 (packages/web/src/state/reducers/rooms.ts:89-112 reduceRoomReset clears member
  // approvals only): after a room reset the members' ask cards and secret cards stay in state,
  // and App.tsx:723-730 shows them inside the bot's direct chat.
  // Fix: clear asks and secretRequests for the room's members next to the approvals.
  it("resetting a room also drops its members' ask and secret cards", () => {
    let state: ChatState = { ...initialChatState, rooms: [room()] };
    state = chatReducer(state, { type: "ask.request", askId: "ask-room", botId: BOT, question: "群里选哪个", options: ["一"], roomId: ROOM });
    state = chatReducer(state, { type: "secret.request", secretId: "sec-room", botId: BOT, keyName: "K", roomId: ROOM });
    const reset = chatReducer(state, { type: "room.reset", roomId: ROOM });
    expect(reset.asks).toEqual({});
    expect(reset.secretRequests).toEqual({});
  });

  // BUG 9 (packages/web/src/state/reducers/rooms.ts:71-87 reduceRoomRemoved): deleting a room
  // removes its conversation, presence and active id only. The cards its turn opened stay keyed
  // by member bot id, so they reappear in each member's direct chat.
  // Fix: drop approvals/asks/secretRequests whose botId is a member of the removed room (the
  // same cleanup reduceRoomReset does for approvals).
  it("deleting a room drops the cards its turn left behind", () => {
    let state: ChatState = { ...initialChatState, rooms: [room()] };
    state = chatReducer(state, { type: "approval.request", approvalId: "ap-room", botId: BOT, command: "ls", reason: "看目录", roomId: ROOM });
    state = chatReducer(state, { type: "ask.request", askId: "ask-room", botId: BOT, question: "还要继续吗", options: ["继续"], roomId: ROOM });
    const removed = chatReducer(state, { type: "room.removed", roomId: ROOM });
    expect(removed.approvals).toEqual({});
    expect(removed.asks).toEqual({});
  });

  it("keeps a resolved card until the owner's next message, then lets it go", () => {
    let state = withApproval();
    state = chatReducer(state, { type: "approval.resolved", approvalId: "ap1", decision: "deny" });
    state = chatReducer(state, { type: "local.appendUserMessage", botId: BOT, text: "算了" });
    expect(state.approvals).toEqual({});
  });
});

describe("secret card after a reload", () => {
  // The secret card only came from the live secret.request event, and chat.history does not carry
  // cards: a phone that opened the page after the request saw just the "请求密钥：…" tool step,
  // with nowhere to type, while the turn waited. Fix: the running call in history rebuilds the card.
  function secretTool(extra: Partial<ToolCallView> = {}): ToolCallView {
    return {
      id: "call-secret",
      botId: BOT,
      messageId: "a1",
      name: "request_secret",
      class: "card",
      summary: "请求密钥：GITHUB_TOKEN_DELETE_REPO",
      status: "running",
      startedAt: 1,
      ...extra,
    };
  }
  const page: ProtocolChatMessage[] = [{ id: "a1", botId: BOT, role: "assistant", text: "要个令牌", createdAt: 1 }];

  it("rebuilds the open card from a running request_secret call, keyed by the call id", () => {
    const state = chatReducer(stateWith({}), { type: "local.setHistory", botId: BOT, messages: page, tools: [secretTool()], hasMore: false });
    expect(state.secretRequests["call-secret"]).toEqual({ secretId: "call-secret", botId: BOT, keyName: "GITHUB_TOKEN_DELETE_REPO" });
  });

  it("keeps the live card's reason when the history page lists the same call", () => {
    let state = chatReducer(stateWith({}), { type: "secret.request", secretId: "call-secret", botId: BOT, keyName: "GITHUB_TOKEN_DELETE_REPO", reason: "删仓库" });
    state = chatReducer(state, { type: "local.setHistory", botId: BOT, messages: page, tools: [secretTool()], hasMore: false });
    expect(state.secretRequests["call-secret"]?.reason).toBe("删仓库");
  });

  it("settles a card whose secret.resolved was missed once the call has finished", () => {
    let state = chatReducer(stateWith({}), { type: "local.setHistory", botId: BOT, messages: page, tools: [secretTool()], hasMore: false });
    state = chatReducer(state, {
      type: "local.setHistory",
      botId: BOT,
      messages: page,
      tools: [secretTool({ status: "ok", output: "已提供" })],
      hasMore: false,
    });
    expect(state.secretRequests["call-secret"]?.decision).toBe("provided");
  });

  it("does not open a card for a finished call", () => {
    const state = chatReducer(stateWith({}), {
      type: "local.setHistory",
      botId: BOT,
      messages: page,
      tools: [secretTool({ status: "cancelled" })],
      hasMore: false,
    });
    expect(state.secretRequests).toEqual({});
  });
});
