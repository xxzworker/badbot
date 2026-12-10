import type { OpenCardRequest, RoomId, ServerEvent, ToolCallView } from "@pibot/protocol";
import type { ChatState, LocalAction } from "../../types.js";

type RoomScoped = { roomId?: RoomId | undefined };

function withoutRoom<T extends RoomScoped>(items: Record<string, T>, roomId: RoomId): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [id, item] of Object.entries(items)) {
    if (item.roomId === roomId) changed = true;
    else next[id] = item;
  }
  return changed ? next : items;
}

/**
 * Drops every card one room's turn opened (approval, ask, secret input). Keyed by the card's own
 * roomId, so a member's direct-chat cards survive a room reset or a deleted room.
 */
export function withoutRoomCards(state: ChatState, roomId: RoomId): ChatState {
  const approvals = withoutRoom(state.approvals, roomId);
  const asks = withoutRoom(state.asks, roomId);
  const secretRequests = withoutRoom(state.secretRequests, roomId);
  if (approvals === state.approvals && asks === state.asks && secretRequests === state.secretRequests) return state;
  return { ...state, approvals, asks, secretRequests };
}

export function reduceApprovalRequest(
  state: ChatState,
  action: Extract<ServerEvent, { type: "approval.request" }>,
): ChatState {
  const { approvalId, botId, command, reason, allowChat, roomId } = action;
  return {
    ...state,
    bots: state.bots.map((b) => (b.id === botId ? { ...b, state: "waiting_approval" as const } : b)),
    approvals: {
      ...state.approvals,
      [approvalId]: {
        approvalId,
        botId,
        command,
        reason,
        ...(allowChat === true ? { allowChat } : {}),
        ...(roomId !== undefined ? { roomId } : {}),
      },
    },
  };
}

export function reduceApprovalResolved(
  state: ChatState,
  action: Extract<ServerEvent, { type: "approval.resolved" }>,
): ChatState {
  const target = state.approvals[action.approvalId];
  if (!target) return state;
  return {
    ...state,
    approvals: {
      ...state.approvals,
      [action.approvalId]: { ...target, resolvedDecision: action.decision, resolvedAt: Date.now() },
    },
  };
}

export function reduceAskRequest(
  state: ChatState,
  action: Extract<ServerEvent, { type: "ask.request" }>,
): ChatState {
  const { askId, botId, question, options, roomId } = action;
  return {
    ...state,
    asks: { ...state.asks, [askId]: { askId, botId, question, options, ...(roomId !== undefined ? { roomId } : {}) } },
  };
}

/**
 * An ask or secret card is the open end of its tool row (same id): once settled, the row says how
 * it ended, in place, without waiting for a reload. Rows of a room carry their roomId.
 */
function settleCardTool(
  state: ChatState,
  toolId: string,
  patch: (tool: ToolCallView) => Pick<ToolCallView, "status" | "output">,
): ChatState {
  for (const [key, conv] of Object.entries(state.conversations)) {
    const tool = conv.tools[toolId];
    if (tool === undefined) continue;
    const { output: _old, ...rest } = tool;
    const next = patch(tool);
    const settled: ToolCallView = {
      ...rest,
      status: next.status,
      endedAt: tool.endedAt ?? Date.now(),
      ...(next.output !== undefined ? { output: next.output } : {}),
    };
    return { ...state, conversations: { ...state.conversations, [key]: { ...conv, tools: { ...conv.tools, [toolId]: settled } } } };
  }
  return state;
}

export function reduceAskResolved(
  state: ChatState,
  action: Extract<ServerEvent, { type: "ask.resolved" }>,
): ChatState {
  const settled = settleCardTool(state, action.askId, (tool) =>
    action.decision === "answered"
      ? // A group never sees what the owner picked (the server leaves it out there too).
        { status: "ok", ...(tool.roomId === undefined && action.answer !== undefined ? { output: action.answer } : {}) }
      : { status: "cancelled" },
  );
  if (!settled.asks[action.askId]) return settled;
  const nextAsks = { ...settled.asks };
  delete nextAsks[action.askId];
  return { ...settled, asks: nextAsks };
}

export function reduceSecretRequest(
  state: ChatState,
  action: Extract<ServerEvent, { type: "secret.request" }>,
): ChatState {
  const { secretId, botId, keyName, reason, roomId } = action;
  return {
    ...state,
    secretRequests: {
      ...state.secretRequests,
      [secretId]: {
        secretId,
        botId,
        keyName,
        ...(reason !== undefined ? { reason } : {}),
        ...(roomId !== undefined ? { roomId } : {}),
      },
    },
  };
}

/** core's summary for request_secret; the card's key name is all the history keeps of the call. */
const SECRET_SUMMARY_PREFIX = "请求密钥：";

/**
 * A tab opened after secret.request went out never saw the card; the history page still lists the
 * call (its id is the secretId) as running while the turn waits, so the card is rebuilt from it. A
 * call the page shows as finished settles a card this tab missed the secret.resolved for.
 */
export function withHistorySecretRequests(state: ChatState, tools: readonly ToolCallView[]): ChatState {
  let secretRequests = state.secretRequests;
  for (const tool of tools) {
    if (tool.name !== "request_secret") continue;
    const known = secretRequests[tool.id];
    if (tool.status === "running") {
      if (known !== undefined) continue;
      const keyName = tool.summary.startsWith(SECRET_SUMMARY_PREFIX) ? tool.summary.slice(SECRET_SUMMARY_PREFIX.length) : "密钥";
      secretRequests = {
        ...secretRequests,
        [tool.id]: { secretId: tool.id, botId: tool.botId, keyName, ...(tool.roomId !== undefined ? { roomId: tool.roomId } : {}) },
      };
    } else if (known !== undefined && known.decision === undefined) {
      const decision = tool.output === "已提供" ? "provided" : "cancelled";
      secretRequests = { ...secretRequests, [tool.id]: { ...known, decision } };
    }
  }
  return secretRequests === state.secretRequests ? state : { ...state, secretRequests };
}

export function reduceSecretResolved(
  state: ChatState,
  action: Extract<ServerEvent, { type: "secret.resolved" }>,
): ChatState {
  const settled = settleCardTool(state, action.secretId, () =>
    action.decision === "provided"
      ? { status: "ok", output: "已提供" }
      : action.decision === "cancelled"
        ? { status: "ok", output: "未提供" }
        : { status: "cancelled" },
  );
  // The tool row now says 已提供 / 未提供 where the bot asked; the input card has done its job.
  if (settled.secretRequests[action.secretId] === undefined) return settled;
  const secretRequests = { ...settled.secretRequests };
  delete secretRequests[action.secretId];
  return { ...settled, secretRequests };
}

type CardPlace = { botId: string } | { roomId: RoomId };

function inPlace(item: { botId: string; roomId?: RoomId | undefined }, place: CardPlace): boolean {
  if ("roomId" in place) return item.roomId === place.roomId;
  return item.botId === place.botId && item.roomId === undefined;
}

/**
 * The newest history page lists the conversation's cards still waiting for the owner: that list
 * is the truth after a reload, a reconnect or an answer given on another device. Open cards of
 * the place it does not list were settled meanwhile and go; an approval already showing how it
 * ended keeps fading out on its own. `undefined`: an older server that does not send the list.
 */
export function withHistoryCards(state: ChatState, place: CardPlace, cards: readonly OpenCardRequest[] | undefined): ChatState {
  if (cards === undefined) return state;
  const keep = <T extends { botId: string; roomId?: RoomId | undefined }>(items: Record<string, T>, open: (item: T) => boolean) =>
    Object.fromEntries(Object.entries(items).filter(([, item]) => !inPlace(item, place) || !open(item)));
  let next: ChatState = {
    ...state,
    approvals: keep(state.approvals, (item) => item.resolvedDecision === undefined),
    asks: keep(state.asks, () => true),
    secretRequests: keep(state.secretRequests, (item) => item.decision === undefined),
  };
  for (const card of cards) {
    if (card.type === "approval.request") next = reduceApprovalRequest(next, card);
    else if (card.type === "ask.request") next = reduceAskRequest(next, card);
    else next = reduceSecretRequest(next, card);
  }
  return next;
}

export function reduceDismissApproval(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.dismissApproval" }>,
): ChatState {
  if (!state.approvals[action.approvalId]) return state;
  const nextApprovals = { ...state.approvals };
  delete nextApprovals[action.approvalId];
  return { ...state, approvals: nextApprovals };
}

export function reduceHandover(state: ChatState, action: Extract<ServerEvent, { type: "browser.handover" }>): ChatState {
  const { handoverId, botId, instruction } = action;
  return { ...state, handovers: { ...state.handovers, [handoverId]: { handoverId, botId, instruction } } };
}

export function reduceHandoverResolved(
  state: ChatState,
  action: Extract<ServerEvent, { type: "browser.handover.resolved" }>,
): ChatState {
  if (state.handovers[action.handoverId] === undefined) return state;
  const handovers = { ...state.handovers };
  delete handovers[action.handoverId];
  return { ...state, handovers };
}

/**
 * A helper run's live state: kept while it runs, dropped when it finishes. A state this build does not
 * know is ignored, so the server can add one without breaking an older page; every role is kept, and
 * each consumer picks the roles it knows.
 */
export function reduceSubagentActivity(
  state: ChatState,
  action: Extract<ServerEvent, { type: "subagent.activity" }>,
): ChatState {
  const { type: _type, ...view } = action;
  if (view.state === "finished") {
    if (state.subagents[view.id] === undefined) return state;
    const subagents = { ...state.subagents };
    delete subagents[view.id];
    return { ...state, subagents };
  }
  if (view.state !== "started" && view.state !== "step" && view.state !== "screen") return state;
  // "screen" is a new frame of the same step: it is not counted.
  const steps = (state.subagents[view.id]?.steps ?? 0) + (view.state === "step" ? 1 : 0);
  return { ...state, subagents: { ...state.subagents, [view.id]: { ...view, steps } } };
}
