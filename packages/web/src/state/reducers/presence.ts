import type { BotView, ServerEvent } from "@pibot/protocol";
import type { ChatState, LocalAction, Presence } from "../../types.js";
import { conversationKey, updateConversation } from "./conversation.js";
import { presenceFromActivity, presenceFromTurnState, RECEIVED_TTL_MS } from "../../utils/presence.js";

export function patchPresence(state: ChatState, key: string, presence: Presence): ChatState {
  return { ...state, presence: { ...state.presence, [key]: presence } };
}

export function withoutRoomActivity(bot: BotView): BotView {
  if (bot.activity?.roomId === undefined) return bot;
  // A session runs one turn at a time, so an activity inside a room means that turn is the room's:
  // the 1:1 chat is idle. Keeping the snapshot's `running` here made the private window believe it
  // was busy, and the bottom line then appeared or not depending on when the snapshot was taken.
  return { ...bot, activity: null, state: "idle" };
}

function staleWhenIdle(presence: Presence): boolean {
  if (presence.kind === "thinking" || presence.kind === "replying") return true;
  return presence.kind === "working" && presence.label !== "正在压缩";
}

export function ingestBotPresence(presence: Record<string, Presence>, bot: BotView): Record<string, Presence> {
  const activity = bot.activity;
  if (activity?.roomId !== undefined) {
    const key = `room:${activity.roomId}`;
    const current = presence[key];
    if (current !== undefined && current.kind !== "idle" && current.kind !== "received") return presence;
    return { ...presence, [key]: presenceFromActivity(activity, bot.id) };
  }
  const key = `bot:${bot.id}`;
  const current = presence[key];
  // A snapshot of an idle bot is the truth: a turn end missed while the socket was down
  // must not leave 正在回复 on screen. 已收到 has its own timer; cards and compaction
  // run outside a turn and clear themselves.
  if (bot.state === "idle" && !activity && current !== undefined && staleWhenIdle(current)) {
    return { ...presence, [key]: { kind: "idle", botId: bot.id, since: Date.now() } };
  }
  if (current !== undefined && current.kind !== "idle") return presence;
  if (activity) return { ...presence, [key]: presenceFromActivity(activity, bot.id) };
  if (bot.state === "running") {
    return { ...presence, [key]: { kind: "thinking", botId: bot.id, since: Date.now() } };
  }
  if (bot.state === "waiting_approval") {
    return { ...presence, [key]: { kind: "waiting", label: "等待确认", botId: bot.id, since: Date.now() } };
  }
  return presence;
}

export function reduceTurnState(
  state: ChatState,
  action: Extract<ServerEvent, { type: "turn.state" }>,
): ChatState {
  const botId = action.botId;
  const at = Date.now();
  if (action.roomId) {
    const roomKey = `room:${action.roomId}`;
    let nextState = state;
    if (action.state === "idle" && nextState.conversations[roomKey]?.streamingMessageId) {
      nextState = updateConversation(nextState, roomKey, (conv) => ({ ...conv, streamingMessageId: null }));
    }
    return patchPresence(nextState, roomKey, presenceFromTurnState(action.state, botId, nextState.presence[roomKey], at));
  }
  const nextBots = state.bots.map((b) => {
    if (b.id !== botId) return b;
    const updated: BotView = { ...b, state: action.state };
    if (action.state === "idle") delete updated.activity;
    return updated;
  });
  let nextState: ChatState = { ...state, bots: nextBots };
  if (action.state === "idle") {
    if (nextState.compactPending[botId]) {
      const nextPending = { ...nextState.compactPending };
      delete nextPending[botId];
      nextState = { ...nextState, compactPending: nextPending };
    }
    const botKey = conversationKey(botId);
    if (nextState.conversations[botKey]?.streamingMessageId) {
      nextState = updateConversation(nextState, botKey, (conv) => ({ ...conv, streamingMessageId: null }));
    }
    for (const [key, conv] of Object.entries(nextState.conversations)) {
      if (key.startsWith("room:") && conv.streamingMessageId) {
        const room = nextState.rooms.find((r) => `room:${r.id}` === key);
        if (room?.speakingBotIds.includes(botId) === true) {
          nextState = updateConversation(nextState, key, (c) => ({ ...c, streamingMessageId: null }));
        }
      }
    }
  }
  return patchPresence(nextState, `bot:${botId}`, presenceFromTurnState(action.state, botId, nextState.presence[`bot:${botId}`], at));
}

export function reduceBotActivity(
  state: ChatState,
  action: Extract<ServerEvent, { type: "bot.activity" }>,
): ChatState {
  const { botId, activity } = action;
  if (activity === null) {
    const roomKeys = Object.entries(state.presence)
      .filter(([key, p]) => key.startsWith("room:") && p.botId === botId && p.kind !== "idle")
      .map(([key]) => key);
    if (roomKeys.length > 0) {
      const presence = { ...state.presence };
      const at = Date.now();
      for (const key of roomKeys) presence[key] = { kind: "idle", botId, since: at };
      return { ...state, presence };
    }
    const nextBots = state.bots.map((b) => (b.id === botId ? { ...b, activity: null } : b));
    let nextState: ChatState = { ...state, bots: nextBots };
    if (nextState.compactPending[botId]) {
      const nextPending = { ...nextState.compactPending };
      delete nextPending[botId];
      nextState = { ...nextState, compactPending: nextPending };
    }
    return patchPresence(nextState, `bot:${botId}`, { kind: "idle", botId, since: Date.now() });
  }
  if (activity.roomId !== undefined) return patchPresence(state, `room:${activity.roomId}`, presenceFromActivity(activity, botId));
  const nextBots = state.bots.map((b) => (b.id === botId ? { ...b, activity } : b));
  let nextState: ChatState = { ...state, bots: nextBots };
  if (activity.kind === "compacting" && nextState.compactPending[botId]) {
    const nextPending = { ...nextState.compactPending };
    delete nextPending[botId];
    nextState = { ...nextState, compactPending: nextPending };
  }
  return patchPresence(nextState, `bot:${botId}`, presenceFromActivity(activity, botId));
}

export function reduceBotUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "bot.update" }>,
): ChatState {
  const { bot } = action;
  const index = state.bots.findIndex((b) => b.id === bot.id);
  const presence = ingestBotPresence(state.presence, bot);
  const privateBot = withoutRoomActivity(bot);
  const nextBots = [...state.bots];
  if (index >= 0) {
    const lastMessageAt = privateBot.lastMessageAt ?? state.bots[index]?.lastMessageAt;
    nextBots[index] = lastMessageAt !== undefined ? { ...privateBot, lastMessageAt } : privateBot;
  } else {
    nextBots.push(privateBot);
  }
  return { ...state, bots: nextBots, presence, activeBotId: state.activeBotId ?? bot.id };
}

export function reduceBotRemoved(
  state: ChatState,
  action: Extract<ServerEvent, { type: "bot.removed" }>,
): ChatState {
  const botId = action.botId;
  const nextBots = state.bots.filter((b) => b.id !== botId);
  const nextActive = state.activeBotId === botId ? (nextBots[0]?.id ?? null) : state.activeBotId;
  const nextPresence = { ...state.presence };
  delete nextPresence[`bot:${botId}`];
  return { ...state, bots: nextBots, activeBotId: nextActive, presence: nextPresence };
}

export function reduceSetBots(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setBots" }>,
): ChatState {
  let presence = state.presence;
  const nextBots = action.bots.map((bot) => {
    presence = ingestBotPresence(presence, bot);
    return withoutRoomActivity(bot);
  });
  for (const id of action.preserveIds ?? []) {
    const current = state.bots.find((bot) => bot.id === id);
    if (current && !nextBots.some((bot) => bot.id === id)) nextBots.push(current);
  }
  const currentActive = state.activeBotId;
  const validActive = currentActive && nextBots.some((b) => b.id === currentActive) ? currentActive : nextBots[0]?.id ?? null;
  return { ...state, bots: nextBots, presence, bootstrapped: true, activeBotId: validActive };
}

export function reducePresenceReceived(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.presenceReceived" }>,
): ChatState {
  const current = state.presence[action.key];
  if (current !== undefined && current.kind !== "idle" && current.kind !== "received") return state;
  const at = Date.now();
  const next: Presence = { kind: "received", since: at, until: at + RECEIVED_TTL_MS };
  if (action.botId !== undefined) next.botId = action.botId;
  return patchPresence(state, action.key, next);
}

export function reducePresenceExpire(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.presenceExpire" }>,
): ChatState {
  const current = state.presence[action.key];
  if (current === undefined || current.kind !== "received") return state;
  const idle: Presence = { kind: "idle", since: Date.now() };
  if (current.botId !== undefined) idle.botId = current.botId;
  return patchPresence(state, action.key, idle);
}
