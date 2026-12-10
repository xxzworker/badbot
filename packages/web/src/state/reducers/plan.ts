import type { BotView, JobId, JobView, PlanItem, ServerEvent } from "@pibot/protocol";
import type { ChatMessage, ChatState, LocalAction } from "../../types.js";
import { formatTokenCount } from "../../utils/format.js";
import { conversationKey, getConversation, updateConversation } from "./conversation.js";

/** The server sends the final list once, then keeps no plan: nothing pending or in progress. */
function isPlanOver(items: PlanItem[]): boolean {
  return items.length > 0 && items.every((item) => item.status === "completed" || item.status === "cancelled");
}

function closePlanWithNote(state: ChatState, botId: string, text: string, at: number): ChatState {
  const key = `bot:${botId}`;
  const closed: ChatState = { ...state, plans: { ...state.plans, [botId]: null } };
  const messages = getConversation(closed, key).messages;
  const last = messages[messages.length - 1];
  if (last?.role === "system" && last.text === text) return closed;
  const note: ChatMessage = {
    id: `plan-note-${at}-${Math.random().toString(36).slice(2, 6)}`,
    botId,
    role: "system",
    text,
    createdAt: at,
  };
  return updateConversation(closed, key, (conv) => ({ ...conv, messages: [...conv.messages, note] }));
}

export function reduceJobUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "job.update" }>,
): ChatState {
  const { job } = action;
  const botId = job.botId;
  const currentJobs = state.jobs[botId] ?? {};
  const nextBotJobs: Record<JobId, typeof job> = { ...currentJobs, [job.id]: job };
  const activeCount = Object.values(nextBotJobs).filter((j) => j.status === "running").length;
  return {
    ...state,
    bots: state.bots.map((b) => (b.id === botId ? { ...b, activeJobs: activeCount } : b)),
    jobs: { ...state.jobs, [botId]: nextBotJobs },
  };
}

export function reduceSilentTurn(
  state: ChatState,
  action: Extract<ServerEvent, { type: "silent.turn" }>,
): ChatState {
  const { botId, reason, at, summary } = action;
  const currentList = state.silentTurns[botId] ?? [];
  return {
    ...state,
    silentTurns: {
      ...state.silentTurns,
      [botId]: [...currentList, { botId, reason, at, ...(summary !== undefined ? { summary } : {}) }],
    },
  };
}

export function reducePlanUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "plan.update" }>,
): ChatState {
  const { botId, items, updatedAt } = action;
  if (isPlanOver(items)) {
    if (items.some((item) => item.status === "completed")) return closePlanWithNote(state, botId, "计划已完成", updatedAt);
    return { ...state, plans: { ...state.plans, [botId]: null } };
  }
  return { ...state, plans: { ...state.plans, [botId]: items.length > 0 ? items : null } };
}

export function reduceContextUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "context.update" }>,
): ChatState {
  return { ...state, bots: state.bots.map((b) => (b.id === action.botId ? { ...b, context: action.usage } : b)) };
}

export function reduceWakeupUpdate(
  state: ChatState,
  action: Extract<ServerEvent, { type: "wakeup.update" }>,
): ChatState {
  const { botId, wakeups } = action;
  const now = Date.now();
  const sorted = [...wakeups].sort((a, b) => a.at - b.at);
  const nextWakeup = sorted.find((w) => w.paused !== true && w.at > now)?.at;
  const nextBots = state.bots.map((b) => {
    if (b.id !== botId) return b;
    const updated: BotView = { ...b };
    if (nextWakeup !== undefined) updated.nextWakeupAt = nextWakeup;
    else delete updated.nextWakeupAt;
    return updated;
  });
  return { ...state, bots: nextBots, wakeups: { ...state.wakeups, [botId]: wakeups } };
}

export function reduceContextCompacted(
  state: ChatState,
  action: Extract<ServerEvent, { type: "context.compacted" }>,
): ChatState {
  const { botId, at, tokensBefore, tokensAfter, dividerId } = action;
  const dividerMsg: ChatMessage = {
    id: dividerId ?? `compacted-${at}-${Math.random().toString(36).slice(2, 6)}`,
    botId,
    role: "system",
    text:
      tokensBefore !== undefined && tokensAfter !== undefined
        ? `上下文已压缩：约 ${formatTokenCount(tokensBefore)} → ${formatTokenCount(tokensAfter)} tokens`
        : tokensBefore !== undefined
          ? `上下文已压缩：压缩前约 ${formatTokenCount(tokensBefore)} tokens`
          : "以上内容已压缩，bot 仍记得要点",
    createdAt: at,
  };
  const nextBots = state.bots.map((b) => {
    if (b.id !== botId || !b.context) return b;
    return { ...b, context: { ...b.context, tokens: null, percent: null } };
  });
  const nextPending = { ...state.compactPending };
  delete nextPending[botId];
  const nextState = updateConversation(state, `bot:${botId}`, (conv) => ({ ...conv, messages: [...conv.messages, dividerMsg] }));
  return { ...nextState, bots: nextBots, compactPending: nextPending };
}

export function reduceModelFallback(
  state: ChatState,
  action: Extract<ServerEvent, { type: "model.fallback" }>,
): ChatState {
  const { botId, roomId, from, to, reason, at } = action;
  const fallbackMsg: ChatMessage = {
    id: `fallback-${at}-${Math.random().toString(36).slice(2, 6)}`,
    botId,
    ...(roomId ? { roomId } : {}),
    role: "system",
    text: `主模型 ${from} 出错，已改用 ${to}（${reason}）`,
    createdAt: at,
  };
  return updateConversation(state, conversationKey(botId, roomId), (conv) => ({
    ...conv,
    messages: [...conv.messages, fallbackMsg],
  }));
}

export function reduceSetWakeups(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setWakeups" }>,
): ChatState {
  return { ...state, wakeups: { ...state.wakeups, [action.botId]: action.wakeups } };
}

export function reduceSetJobs(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setJobs" }>,
): ChatState {
  const { botId, jobs } = action;
  const previous = state.jobs[botId] ?? {};
  const nextBotJobs: Record<JobId, JobView> = { ...previous };
  for (const job of jobs) {
    const known = previous[job.id];
    // A job-list response can land after the job.update that ended the job; the ended record wins.
    const stale = known !== undefined && known.status !== "running" && job.status === "running";
    nextBotJobs[job.id] = stale ? known : job;
  }
  const activeCount = Object.values(nextBotJobs).filter((job) => job.status === "running").length;
  return {
    ...state,
    bots: state.bots.map((bot) => (bot.id === botId ? { ...bot, activeJobs: activeCount } : bot)),
    jobs: { ...state.jobs, [botId]: nextBotJobs },
  };
}

export function reduceSetPlan(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setPlan" }>,
): ChatState {
  return { ...state, plans: { ...state.plans, [action.botId]: action.items } };
}

export function reduceToggleSilentHistory(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.toggleSilentHistory" }>,
): ChatState {
  const current = !!state.showSilentHistory[action.botId];
  return { ...state, showSilentHistory: { ...state.showSilentHistory, [action.botId]: !current } };
}

export function reduceSetCompactPending(
  state: ChatState,
  action: Extract<LocalAction, { type: "local.setCompactPending" }>,
): ChatState {
  const next = { ...state.compactPending };
  if (action.pending) next[action.botId] = true;
  else delete next[action.botId];
  return { ...state, compactPending: next };
}
