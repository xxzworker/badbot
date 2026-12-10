import type { HistoryCursor } from "@pibot/protocol";
import type { BotId, RoomId, ServerEvent } from "@pibot/protocol";
import type {
  ChatState,
  ConversationState,
  LocalAction,
  ChatMessage,
  SidebarPreview,
} from "../../types.js";
import { lastVisibleMessage } from "../../utils/botThread.js";

export function initialConversationState(): ConversationState {
  return {
    messages: [],
    tools: {},
    streamingMessageId: null,
    draft: "",
    historyLoaded: false,
    hasMoreHistory: false,
    loadingEarlier: false,
  };
}

/** The earliest loaded entry, preserving transcript order when timestamps tie. */
export function earlierHistoryBefore(messages: readonly ChatMessage[]): HistoryCursor | null {
  const first = messages[0];
  if (first === undefined) return null;
  const oldest = messages.reduce((min, message) => message.createdAt < min.createdAt ? message : min, first);
  return { createdAt: oldest.createdAt, id: oldest.id };
}

/** Whether an older page should be requested now: there is one, and none is already on its way. */
export function canLoadEarlier(conv: ConversationState | undefined): boolean {
  return !!conv && conv.historyLoaded && conv.hasMoreHistory && !conv.loadingEarlier && conv.messages.length > 0;
}

export function conversationKey(botId?: BotId | null, roomId?: RoomId | null): string {
  if (roomId) return `room:${roomId}`;
  if (botId) return `bot:${botId}`;
  throw new Error("Either botId or roomId must be provided to determine conversation key");
}

/**
 * Sidebar line for a conversation. Loaded history is the truth; otherwise the newer of the server
 * preview and whatever arrived live (a send or an event) since the app opened. The reply still
 * streaming joins once it is done: its row says the chat is at work meanwhile, and a line that
 * changed with every token would re-render the whole chat list.
 */
export function conversationPreview(state: ChatState, key: string): SidebarPreview | undefined {
  const conv = state.conversations[key];
  const streamingId = conv?.streamingMessageId ?? null;
  const messages = conv?.messages ?? [];
  const last = lastVisibleMessage(streamingId === null ? messages : messages.filter((message) => message.id !== streamingId));
  const live =
    last === undefined
      ? undefined
      : { text: last.text || (last.attachments?.length ? "[图片]" : ""), time: last.createdAt };
  if (conv?.historyLoaded === true) return live;
  const stored = state.previews[key];
  if (live === undefined) return stored;
  if (stored === undefined) return live;
  return live.time >= stored.time ? live : stored;
}

export function samePreview(a: SidebarPreview, b: SidebarPreview): boolean {
  return a.text === b.text && a.time === b.time;
}

/** The old conversation's line must not outlive a reset. */
export function withoutPreview(state: ChatState, key: string): Record<string, SidebarPreview> {
  if (!(key in state.previews)) return state.previews;
  const { [key]: _dropped, ...rest } = state.previews;
  return rest;
}

export function getConversation(state: ChatState, key: string): ConversationState {
  return state.conversations[key] ?? initialConversationState();
}

export function updateConversation(
  state: ChatState,
  key: string,
  updater: (conv: ConversationState) => ConversationState,
): ChatState {
  const current = state.conversations[key] ?? initialConversationState();
  return {
    ...state,
    conversations: {
      ...state.conversations,
      [key]: updater(current),
    },
  };
}

export function reduceEarlierHistory(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.earlierHistoryStart" | "local.earlierHistoryEnd" }>,
): ChatState {
  const loading = action.type === "local.earlierHistoryStart";
  return updateConversation(state, action.key, (conv) => ({ ...conv, loadingEarlier: loading }));
}

export function reduceSetPreviews(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setPreviews" }>,
): ChatState {
  const previews: Record<string, SidebarPreview> = {};
  for (const preview of action.previews) {
    if (preview.roomId === undefined && preview.botId === undefined) continue;
    previews[conversationKey(preview.botId, preview.roomId)] = { text: preview.text, time: preview.at };
  }
  return { ...state, previews };
}

export function reduceSelectBot(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.selectBot" }>,
): ChatState {
  return {
    ...state,
    activeBotId: action.botId,
    activeRoomId: null,
    sidebarOpen: false,
    ...(state.lightboxUrl !== null ? { lightboxUrl: null, lightboxUrls: undefined } : {}),
  };
}

export function reduceSetConnectionStatus(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setConnectionStatus" }>,
): ChatState {
  // A finished event sent while the socket was down never arrives: start the running helpers over,
  // the app asks the server for the browser one once connected.
  if (action.status === "connected" && state.connection !== "connected") return { ...state, connection: action.status, subagents: {} };
  return { ...state, connection: action.status };
}

export function reduceSetDraft(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setDraft" }>,
): ChatState {
  const key = `bot:${action.botId}`;
  return updateConversation(state, key, (conv) => ({ ...conv, draft: action.draft }));
}

export function reduceSetLightbox(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setLightbox" }>,
): ChatState {
  return {
    ...state,
    lightboxUrl: action.url,
    lightboxUrls: action.url === null ? undefined : action.urls,
  };
}

export function reduceToggleSidebar(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.toggleSidebar" }>,
): ChatState {
  return {
    ...state,
    sidebarOpen: action.open !== undefined ? action.open : !state.sidebarOpen,
  };
}

export function reduceChatReset(
  state: ChatState,
  action: Extract<ServerEvent, { type: "chat.reset" }>,
): ChatState {
  const botId = action.botId;
  const key = `bot:${botId}`;
  const nextPlans = { ...state.plans, [botId]: null };
  const nextSilent = { ...state.silentTurns, [botId]: [] };
  const nextApprovals = { ...state.approvals };
  let approvalsChanged = false;
  for (const [id, appr] of Object.entries(nextApprovals)) {
    if (appr.botId === botId && appr.roomId === undefined) {
      delete nextApprovals[id];
      approvalsChanged = true;
    }
  }
  const nextAsks = { ...state.asks };
  let asksChanged = false;
  for (const [id, ask] of Object.entries(nextAsks)) {
    if (ask.botId === botId && ask.roomId === undefined) {
      delete nextAsks[id];
      asksChanged = true;
    }
  }
  const nextSecrets = { ...state.secretRequests };
  let secretsChanged = false;
  for (const [id, request] of Object.entries(nextSecrets)) {
    if (request.botId === botId && request.roomId === undefined) {
      delete nextSecrets[id];
      secretsChanged = true;
    }
  }
  const resetState = updateConversation(state, key, (conv) => ({
    ...conv,
    messages: [],
    tools: {},
    streamingMessageId: null,
  }));
  const nextPending = state.compactPending[botId]
    ? (() => {
        const copy = { ...state.compactPending };
        delete copy[botId];
        return copy;
      })()
    : state.compactPending;
  return {
    ...resetState,
    previews: withoutPreview(state, key),
    plans: nextPlans,
    silentTurns: nextSilent,
    compactPending: nextPending,
    approvals: approvalsChanged ? nextApprovals : state.approvals,
    asks: asksChanged ? nextAsks : state.asks,
    secretRequests: secretsChanged ? nextSecrets : state.secretRequests,
    presence: { ...resetState.presence, [key]: { kind: "idle", botId, since: Date.now() } },
  };
}
