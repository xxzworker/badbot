import type { RoomView, ServerEvent } from "@pibot/protocol";
import type { ChatMessage, ChatState, LocalAction, Presence } from "../../types.js";
import { withHistoryCards, withoutRoomCards } from "./cards.js";
import { conversationKey, updateConversation, withoutPreview } from "./conversation.js";
import { mergeMessages, mergeTools, withoutConfirmedRows } from "./messages.js";

/**
 * The room runtime's view is the truth about turns: nobody speaking and nobody queued means
 * nobody is busy, even when the event that ended the last turn never arrived.
 */
function settleRoomPresence(state: ChatState, rooms: readonly RoomView[]): ChatState {
  let presence = state.presence;
  for (const room of rooms) {
    if (room.speakingBotIds.length > 0 || room.queue.length > 0) continue;
    const key = `room:${room.id}`;
    const current = presence[key];
    if (current === undefined || current.kind === "idle") continue;
    const idle: Presence = { kind: "idle", since: Date.now() };
    if (current.botId !== undefined) idle.botId = current.botId;
    presence = { ...presence, [key]: idle };
  }
  return presence === state.presence ? state : { ...state, presence };
}

export function reduceSetRooms(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setRooms" | "rooms.list" }>,
): ChatState {
  return settleRoomPresence({ ...state, rooms: action.rooms }, action.rooms);
}

export function reduceSelectRoom(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.selectRoom" }>,
): ChatState {
  return {
    ...state,
    activeRoomId: action.roomId,
    activeBotId: null,
    sidebarOpen: false,
    ...(state.lightboxUrl !== null ? { lightboxUrl: null, lightboxUrls: undefined } : {}),
  };
}

export function reduceRoomUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "room.update" }>,
): ChatState {
  const { room } = action;
  const index = state.rooms.findIndex((r) => r.id === room.id);
  const nextRooms = [...state.rooms];
  if (index >= 0) nextRooms[index] = room;
  else nextRooms.push(room);
  let nextState: ChatState = { ...state, rooms: nextRooms };
  if (room.speakingBotIds.length === 0) {
    const roomKey = `room:${room.id}`;
    if (nextState.conversations[roomKey]?.streamingMessageId) {
      nextState = updateConversation(nextState, roomKey, (conv) => ({ ...conv, streamingMessageId: null }));
    }
  }
  return settleRoomPresence(nextState, [room]);
}

export function reduceRoomRemoved(
  state: ChatState,
  action: Extract<ServerEvent, { type: "room.removed" }>,
): ChatState {
  const roomId = action.roomId;
  const nextRooms = state.rooms.filter((r) => r.id !== roomId);
  const nextActiveRoom = state.activeRoomId === roomId ? null : state.activeRoomId;
  const nextConversations = { ...state.conversations };
  delete nextConversations[`room:${roomId}`];
  const nextPresence = { ...state.presence };
  delete nextPresence[`room:${roomId}`];
  return {
    ...withoutRoomCards(state, roomId),
    rooms: nextRooms,
    activeRoomId: nextActiveRoom,
    conversations: nextConversations,
    presence: nextPresence,
  };
}

export function reduceRoomReset(
  state: ChatState,
  action: Extract<ServerEvent, { type: "room.reset" }>,
): ChatState {
  const roomId = action.roomId;
  const key = `room:${roomId}`;
  const resetState = updateConversation(withoutRoomCards(state, roomId), key, (conv) => ({
    ...conv,
    messages: [],
    tools: {},
    streamingMessageId: null,
  }));
  return {
    ...resetState,
    previews: withoutPreview(resetState, key),
    presence: { ...resetState.presence, [key]: { kind: "idle", since: Date.now() } },
  };
}

export function reduceSetRoomHistory(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setRoomHistory" | "local.mergeRoomHistory" }>,
): ChatState {
  const { roomId, messages, tools, hasMore } = action;
  const key = `room:${roomId}`;
  const withCards = action.type === "local.setRoomHistory" ? withHistoryCards(state, { roomId }, action.cards) : state;
  return updateConversation(withCards, key, (conv) => {
    // A first page that came back empty means the transcript is gone server-side, so it clears
    // the stale rows; an older page that came back empty changes nothing.
    const base =
      action.type === "local.setRoomHistory" && messages.length === 0
        ? withoutConfirmedRows(conv.messages, conv.streamingMessageId)
        : conv.messages;
    const mergedMsgs = mergeMessages(base, messages, action.type === "local.mergeRoomHistory");
    const mergedToolsMap = mergeTools(conv.tools, tools);
    const streamingId = conv.streamingMessageId && messages.some((m) => m.id === conv.streamingMessageId) ? null : conv.streamingMessageId;
    return {
      ...conv,
      messages: mergedMsgs,
      tools: mergedToolsMap,
      streamingMessageId: streamingId,
      historyLoaded: true,
      hasMoreHistory: hasMore,
      // An older page leaves the newest rows as unconfirmed as they were.
      cached: action.type === "local.mergeRoomHistory" && conv.cached === true,
    };
  });
}

export function reduceAppendRoomUserMessage(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.appendRoomUserMessage" }>,
): ChatState {
  const { roomId, text, id, clientId, attachments, delivery } = action;
  const msg: ChatMessage = {
    id: id ?? `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    botId: "",
    roomId,
    role: "user",
    text,
    origin: "human",
    createdAt: Date.now(),
  };
  if (clientId !== undefined) msg.clientId = clientId;
  if (attachments !== undefined) msg.attachments = attachments;
  if (delivery !== undefined) {
    msg.delivery = delivery;
    // Only a local send still waiting for the server can be undone by a later failure.
    msg.sendPending = delivery === "sending" || delivery === "queued";
  }

  const room = state.rooms.find((r) => r.id === roomId);
  const memberIds = room?.memberIds ?? [];
  const nextApprovals = { ...state.approvals };
  let approvalsChanged = false;
  for (const [apprId, appr] of Object.entries(nextApprovals)) {
    if (memberIds.includes(appr.botId) && appr.resolvedDecision) {
      delete nextApprovals[apprId];
      approvalsChanged = true;
    }
  }
  const key = `room:${roomId}`;
  const nextState = approvalsChanged ? { ...state, approvals: nextApprovals } : state;
  return updateConversation(nextState, key, (conv) => ({ ...conv, messages: [...conv.messages, msg], draft: "" }));
}

export function reduceSetRoomDraft(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setRoomDraft" }>,
): ChatState {
  return updateConversation(state, `room:${action.roomId}`, (conv) => ({ ...conv, draft: action.draft }));
}
