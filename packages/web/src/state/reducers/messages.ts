import type { MessageId, ServerEvent, ToolCallView } from "@pibot/protocol";
import type { ChatMessage, ChatState, LocalAction } from "../../types.js";
import { withHistoryCards, withHistorySecretRequests } from "./cards.js";
import { conversationKey, updateConversation } from "./conversation.js";

/**
 * Puts `msg` where its first match sits (same id, or same clientId) and drops every other match.
 * The optimistic copy, the queued row and pi's echo of one send can all be in the list under
 * different ids; replacing only one of them left two bubbles sharing a row key.
 */
export function upsertMessage(list: ChatMessage[], msg: ChatMessage, id: MessageId = msg.id): ChatMessage[] {
  const matches = (m: ChatMessage) =>
    m.id === id || messageKeys(m).some((key) => messageKeys(msg).includes(key));
  const first = list.findIndex(matches);
  if (first < 0) return [...list, msg];
  const next: ChatMessage[] = [];
  list.forEach((m, i) => {
    if (i === first) next.push(msg);
    else if (!matches(m)) next.push(m);
  });
  return next;
}

/**
 * A first page that comes back empty means the server-side transcript is gone (reset on another
 * device while this tab was offline). Everything the server confirmed is stale; only what it has
 * not seen yet stays: an unconfirmed send and the reply still streaming.
 */
export function withoutConfirmedRows(list: ChatMessage[], streamingId: MessageId | null): ChatMessage[] {
  return list.filter(
    (m) => (m.role !== "user" && m.role !== "assistant") || m.id === streamingId || isUnconfirmed(m),
  );
}

/** A sender's copy that has not been confirmed by the server yet. */
function isUnconfirmed(msg: ChatMessage): boolean {
  return msg.delivery === "sending" || msg.delivery === "queued" || msg.delivery === "failed";
}

function messageKeys(message: ChatMessage): string[] {
  return [
    `id:${message.id}`,
    ...(message.liveId !== undefined ? [`id:${message.liveId}`] : []),
    ...(message.clientId !== undefined ? [`client:${message.clientId}`] : []),
    ...(message.clientIds ?? []).map((id) => `client:${id}`),
  ];
}

export function mergeMessages(existing: ChatMessage[] = [], incoming: ChatMessage[], prepend = false): ChatMessage[] {
  const map = new Map<MessageId, ChatMessage>();
  const identities = new Map<string, MessageId>();
  for (const message of existing) {
    map.set(message.id, message);
    for (const key of messageKeys(message)) identities.set(key, message.id);
  }
  for (const message of incoming) {
    const matches = new Set(messageKeys(message).flatMap((key) => {
      const id = identities.get(key);
      return id !== undefined && map.has(id) ? [id] : [];
    }));
    const prevId = matches.values().next().value;
    const prev = prevId !== undefined ? map.get(prevId) : undefined;
    const merged: ChatMessage = prev === undefined ? message : {
      ...prev,
      ...message,
      text: message.text || prev.text,
      sendPending: false,
      ...(message.attachments === undefined && prev.attachments !== undefined ? { attachments: prev.attachments } : {}),
      ...(message.delivery === undefined && isUnconfirmed(prev) ? { delivery: "delivered" as const } : {}),
    };
    for (const id of matches) map.delete(id);
    map.set(merged.id, merged);
    for (const key of messageKeys(merged)) identities.set(key, merged.id);
  }
  const order = new Map<string, number>();
  for (const message of prepend ? [...incoming, ...existing] : [...existing, ...incoming]) {
    if (!order.has(message.id)) order.set(message.id, order.size);
  }
  return Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

function isFinished(status: ToolCallView["status"]): boolean {
  return status === "ok" || status === "error" || status === "cancelled";
}

/**
 * A step that already ended never goes back to running: the frame that would do it is late (a
 * replay, or an update that lost the race to the step's own end), and runningTool() would then
 * show "正在操作电脑…" for a step that is over.
 */
export function mergeTool(prev: ToolCallView | undefined, tool: ToolCallView): ToolCallView {
  if (prev === undefined) return tool;
  if (isFinished(prev.status) && !isFinished(tool.status)) return prev;
  return { ...prev, ...tool };
}

export function mergeTools(
  existing: Record<string, ToolCallView> = {},
  incoming: ToolCallView[],
): Record<string, ToolCallView> {
  const next = { ...existing };
  for (const tool of incoming) {
    next[tool.id] = mergeTool(next[tool.id], tool);
  }
  return next;
}

/**
 * A repeated start, or a start that lost the race to its own deltas, must not blank the bubble:
 * keep the text and the reasoning already streamed into the same assistant row.
 */
function keepStreamedText(list: readonly ChatMessage[], msg: ChatMessage): ChatMessage {
  if (msg.role !== "assistant") return msg;
  const prev = list.find((m) => m.id === msg.id);
  if (prev === undefined) return msg;
  const text = msg.text === "" ? prev.text : msg.text;
  const thinking = msg.thinking === undefined || msg.thinking === "" ? prev.thinking : msg.thinking;
  if (text === msg.text && thinking === msg.thinking) return msg;
  const next: ChatMessage = { ...msg, text };
  if (thinking !== undefined) next.thinking = thinking;
  return next;
}

export function reduceMessageStart(
  state: ChatState,
  action: Extract<ServerEvent, { type: "message.start" }>,
): ChatState {
  const msg = action.message;
  const key = conversationKey(msg.botId, msg.roomId);
  const existing = state.conversations[key]?.messages ?? [];
  if (existing.some((message) => message.liveId === msg.id && message.id !== msg.id)) return state;
  const incoming = keepStreamedText(existing, msg);
  let nextState = updateConversation(state, key, (conv) => ({
    ...conv,
    messages: upsertMessage(conv.messages, incoming),
    streamingMessageId: incoming.role === "assistant" ? incoming.id : conv.streamingMessageId,
  }));
  if (!msg.roomId) {
    nextState = {
      ...nextState,
      bots: nextState.bots.map((b) => (b.id === msg.botId ? { ...b, lastMessageAt: msg.createdAt } : b)),
    };
  }
  if (msg.roomId) {
    const roomId = msg.roomId;
    nextState = {
      ...nextState,
      rooms: nextState.rooms.map((r) =>
        r.id === roomId
          ? {
              ...r,
              lastMessageAt: msg.createdAt,
              speakingBotIds:
                msg.role === "assistant" && msg.botId && !r.speakingBotIds.includes(msg.botId)
                  ? [...r.speakingBotIds, msg.botId]
                  : r.speakingBotIds,
            }
          : r,
      ),
    };
  }
  return nextState;
}

export function reduceMessageDelta(
  state: ChatState,
  action: Extract<ServerEvent, { type: "message.delta" }>,
): ChatState {
  const { botId, roomId, messageId, textDelta, thinking } = action;
  const key = conversationKey(botId, roomId);
  return updateConversation(state, key, (conv) => {
    const list = conv.messages;
    const index = list.findIndex((m) => m.id === messageId || m.liveId === messageId);
    let nextList: ChatMessage[];
    if (index >= 0) {
      const target = list[index]!;
      // A frame for a row that already holds its final text and is not the row being streamed is
      // late (a replay, or a delta that lost the race to its own end): appending would lengthen a
      // finished reply and reopen the bubble, which hides its last paragraph.
      if (conv.streamingMessageId !== messageId && target.text !== "") return conv;
      nextList = [...list];
      nextList[index] = thinking
        ? { ...target, thinking: (target.thinking ?? "") + textDelta }
        : { ...target, text: target.text + textDelta };
    } else {
      const synth: ChatMessage = {
        id: messageId,
        botId,
        ...(roomId ? { roomId } : {}),
        role: "assistant",
        text: thinking ? "" : textDelta,
        ...(thinking ? { thinking: textDelta } : {}),
        createdAt: Date.now(),
      };
      nextList = [...list, synth];
    }
    return { ...conv, messages: nextList, streamingMessageId: messageId };
  });
}

export function reduceMessageEnd(
  state: ChatState,
  action: Extract<ServerEvent, { type: "message.end" }>,
): ChatState {
  const { botId, roomId, messageId, message } = action;
  const key = conversationKey(botId, roomId);
  if (state.conversations[key]?.messages.some((item) => item.liveId === messageId && item.id !== messageId)) return state;
  return updateConversation(state, key, (conv) => ({
    ...conv,
    messages: upsertMessage(conv.messages, message, messageId),
    streamingMessageId: conv.streamingMessageId === messageId ? null : conv.streamingMessageId,
  }));
}

export function reduceToolUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "tool.update" }>,
): ChatState {
  const { tool } = action;
  const key = conversationKey(tool.botId, tool.roomId);
  return updateConversation(state, key, (conv) => {
    const message = conv.messages.find((item) => item.id === tool.messageId || item.liveId === tool.messageId);
    const canonical = message === undefined ? tool : { ...tool, messageId: message.id };
    const mergedTool = mergeTool(conv.tools[tool.id], canonical);
    return { ...conv, tools: { ...conv.tools, [tool.id]: mergedTool } };
  });
}

export function reduceMessageDelivery(
  state: ChatState,
  action: Extract<ServerEvent, { type: "message.delivery" }>,
): ChatState {
  const { botId, messageId, clientId, state: deliveryState } = action;
  return updateConversation(state, `bot:${botId}`, (conv) => {
    const index = conv.messages.findIndex((m) => m.id === messageId || m.liveId === messageId || (clientId !== undefined && (m.clientId === clientId || m.clientIds?.includes(clientId))));
    if (index < 0) return conv;
    // Delivery only moves forward: a queued frame that arrives after the delivered one is late and
    // must not put 排队中 back on a row the model already has.
    if (deliveryState === "queued" && conv.messages[index]!.delivery === "delivered") return conv;
    const messages = [...conv.messages];
    messages[index] = { ...messages[index]!, delivery: deliveryState, sendPending: false };
    return { ...conv, messages };
  });
}

export function reduceMessageReactions(
  state: ChatState,
  action: Extract<ServerEvent, { type: "message.reactions" }>,
): ChatState {
  const { botId, roomId, messageId, reactions } = action;
  const key = conversationKey(botId, roomId);
  return updateConversation(state, key, (conv) => {
    const index = conv.messages.findIndex((message) => message.id === messageId);
    if (index < 0) return conv;
    const messages = [...conv.messages];
    messages[index] = { ...messages[index]!, reactions };
    return { ...conv, messages };
  });
}

export function reduceSetHistory(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setHistory" | "local.mergeHistory" }>,
): ChatState {
  const { botId, messages, tools, hasMore, plan } = action;
  const pending = action.type === "local.setHistory" ? action.pending ?? [] : [];
  const key = `bot:${botId}`;
  // The newest page carries the server's open plan; no plan there means it closed.
  const nextPlans =
    action.type === "local.setHistory"
      ? { ...state.plans, [botId]: plan !== undefined && plan.length > 0 ? plan : null }
      : state.plans;
  const nextState = updateConversation(state, key, (conv) => {
    const base = action.type === "local.setHistory" && messages.length === 0 ? withoutConfirmedRows(conv.messages, conv.streamingMessageId) : conv.messages;
    const mergedMsgs = mergeMessages(base, messages, action.type === "local.mergeHistory");
    // Inbox history also confirms optimistic sends, including ones whose ack was lost.
    // Keep delivered transcript rows when a stale inbox snapshot still lists them.
    const pendingToMerge = pending.filter((item) => {
      const existing = mergedMsgs.find(
        (message) => messageKeys(message).some((key) => messageKeys(item).includes(key)),
      );
      return existing === undefined || isUnconfirmed(existing);
    });
    const withPending = mergeMessages(mergedMsgs, pendingToMerge);
    const mergedToolsMap = mergeTools(conv.tools, tools);
    const streamingId = conv.streamingMessageId && messages.some((m) => m.id === conv.streamingMessageId || m.liveId === conv.streamingMessageId) ? null : conv.streamingMessageId;
    return {
      ...conv,
      messages: withPending,
      tools: mergedToolsMap,
      streamingMessageId: streamingId,
      historyLoaded: true,
      hasMoreHistory: hasMore,
      // An older page leaves the newest rows as unconfirmed as they were.
      cached: action.type === "local.mergeHistory" && conv.cached === true,
    };
  });
  const withCards = action.type === "local.setHistory" ? withHistoryCards(nextState, { botId }, action.cards) : nextState;
  // An older server sends no cards; the open request_secret calls on the page still rebuild those.
  return withHistorySecretRequests({ ...withCards, plans: nextPlans }, tools);
}

export function reduceAppendUserMessage(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.appendUserMessage" }>,
): ChatState {
  const { botId, text, id, clientId, attachments, delivery } = action;
  const targetBot = state.bots.find((b) => b.id === botId);
  const isBusy = targetBot && targetBot.state !== "idle";
  const resolvedDelivery = delivery ?? (isBusy ? "queued" : undefined);
  const msg: ChatMessage = {
    id: id ?? `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    botId,
    role: "user",
    text,
    origin: "human",
    createdAt: Date.now(),
  };
  if (clientId !== undefined) msg.clientId = clientId;
  if (attachments !== undefined) msg.attachments = attachments;
  if (resolvedDelivery !== undefined) {
    msg.delivery = resolvedDelivery;
    // Only a local send still waiting for the server can be undone by a later failure.
    msg.sendPending = resolvedDelivery === "sending" || resolvedDelivery === "queued";
  }
  const nextApprovals = { ...state.approvals };
  let approvalsChanged = false;
  for (const [apprId, appr] of Object.entries(nextApprovals)) {
    if (appr.botId === botId && appr.resolvedDecision) {
      delete nextApprovals[apprId];
      approvalsChanged = true;
    }
  }
  const key = `bot:${botId}`;
  const nextState = approvalsChanged ? { ...state, approvals: nextApprovals } : state;
  return updateConversation(nextState, key, (conv) => ({ ...conv, messages: [...conv.messages, msg], draft: "" }));
}

export function reduceUpdateMessageDelivery(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.updateMessageDelivery" }>,
): ChatState {
  const { botId, roomId, clientId, messageId, delivery } = action;
  const key = botId ? `bot:${botId}` : roomId ? `room:${roomId}` : null;
  if (!key) return state;
  return updateConversation(state, key, (conv) => ({
    ...conv,
    messages: conv.messages.map((m) => {
      if ((clientId !== undefined && m.clientId === clientId) || (messageId !== undefined && m.id === messageId)) {
        // A lost ack or connection cannot undo the server's echo/history/delivery event.
        if (delivery === "failed" && !m.sendPending) return m;
        // The send ack only means "accepted". A message the server queued (e.g. during a
        // compaction) stays queued until its own message.delivery says otherwise.
        return {
          ...m,
          delivery: delivery === "delivered" && m.delivery === "queued" ? "queued" : delivery,
          sendPending: false,
        };
      }
      return m;
    }),
  }));
}

/** A local system line (已停止, why a send failed); it lives until the next history load. */
export function reduceAppendNotice(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.appendNotice" }>,
): ChatState {
  const key = conversationKey(action.botId, action.roomId);
  return updateConversation(state, key, (conv) => {
    const last = conv.messages[conv.messages.length - 1];
    if (last?.role === "system" && last.text === action.text) return conv;
    const closing: ChatMessage = {
      id: `closing-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      botId: action.botId ?? "",
      ...(action.roomId !== undefined ? { roomId: action.roomId } : {}),
      role: "system",
      text: action.text,
      createdAt: Date.now(),
    };
    return { ...conv, messages: [...conv.messages, closing] };
  });
}
