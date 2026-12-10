import type { BotActivity, BotId, JobView, ToolCallView, TurnState } from "@pibot/protocol";
import type { ChatState, ConversationKey, Presence } from "../types.js";
import { activityText, runningTool } from "./chatView.js";
import { jobDisplayTitle } from "./format.js";

/** Optimistic `received` presence expires if no real activity arrives. */
export const RECEIVED_TTL_MS = 10_000;
/** User-bubble 「已收到」 fades after this. */
export const RECEIVED_RECEIPT_MS = 1_000;

export const IDLE_PRESENCE: Presence = Object.freeze({ kind: "idle", since: 0 });

/** Core's room-turn label while the bot finishes a private run first (session-runtime). */
export const BUSY_ELSEWHERE_LABEL = "忙着，稍后回";

const WORKING_MAX_CHARS =20;

/** Core's live thinking phrase (「正在…」, short, no punctuation); anything else stays 思考中. */
const THINKING_PHRASE = /^正在[\p{Script=Han}A-Za-z0-9]{1,10}$/u;

export function capChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** Short working phrase from a tool; never commands, paths, or tool names. */
export function workingLabelFromTool(tool: ToolCallView): string {
  return capChars(activityText(tool).replace(/…$/u, ""), WORKING_MAX_CHARS);
}

export function isPresenceBusy(presence: Presence): boolean {
  return presence.kind !== "idle";
}

/**
 * Whether the status line at the foot of the stream should speak for this presence. Busy states
 * always do; a waiting state does too (等待确认 / 等你选择 / 等另一个助手回复), unless a card on
 * screen already asks the owner the same thing.
 */
export function showsStatusLine(presence: Presence, cardOnScreen: boolean): boolean {
  if (presence.kind === "idle") return false;
  if (presence.kind === "waiting") return !cardOnScreen;
  return true;
}

/**
 * A bot whose turn ended on a background job is still at work: the job wakes it when done.
 * With nothing else going on, the oldest running job speaks for the chat so it does not look stopped.
 */
export function presenceWithJobs(presence: Presence, jobs: readonly JobView[]): Presence {
  if (presence.kind !== "idle") return presence;
  const job = jobs
    .filter((item) => item.status === "running")
    .reduce<JobView | undefined>((oldest, item) => (oldest === undefined || item.startedAt < oldest.startedAt ? item : oldest), undefined);
  if (job === undefined) return presence;
  return { kind: "waiting", label: `等「${capChars(jobDisplayTitle(job), 16)}」跑完`, botId: job.botId, since: job.startedAt };
}

export function resolvePresence(presence: Presence | undefined, now = Date.now()): Presence {
  if (presence === undefined) return IDLE_PRESENCE;
  if (presence.kind === "received" && presence.until !== undefined && now >= presence.until) {
    const idle: Presence = { kind: "idle", since: presence.since };
    if (presence.botId !== undefined) idle.botId = presence.botId;
    return idle;
  }
  return presence;
}

export function presenceFromActivity(activity: BotActivity, botId: BotId): Presence {
  const since = activity.since;
  switch (activity.kind) {
    case "received":
      return { kind: "received", botId, since };
    case "thinking":
      return THINKING_PHRASE.test(activity.label)
        ? { kind: "thinking", label: activity.label, botId, since }
        : { kind: "thinking", botId, since };
    case "replying":
      return { kind: "replying", botId, since };
    case "tool":
      return { kind: "working", label: "正在处理", botId, since };
    case "waiting_approval":
      return { kind: "waiting", label: "等待确认", botId, since };
    case "waiting_input":
      return { kind: "waiting", label: "等你选择", botId, since };
    case "waiting_bot":
      // Only the fixed group-wait line passes; an ask's label can carry the peer's raw command.
      return { kind: "waiting", label: activity.label === BUSY_ELSEWHERE_LABEL ? BUSY_ELSEWHERE_LABEL : "等待其他助手回复", botId, since };
    case "compacting":
      return { kind: "working", label: "正在压缩", botId, since };
  }
}

export function presenceFromTurnState(
  state: TurnState,
  botId: BotId,
  previous: Presence | undefined,
  at = Date.now(),
): Presence {
  if (state === "idle") return { kind: "idle", botId, since: at };
  if (state === "waiting_approval") return { kind: "waiting", label: "等待确认", botId, since: at };
  if (
    previous !== undefined &&
    (previous.kind === "working" || previous.kind === "replying" || previous.kind === "waiting")
  ) {
    return previous.botId === botId ? previous : { ...previous, botId };
  }
  // A turn.state ping must not wipe the live thinking phrase.
  if (previous?.kind === "thinking") return previous.botId === botId ? previous : { ...previous, botId };
  return { kind: "thinking", botId, since: at };
}

/** Every on-screen status word. Optional actor name is for room rows (`A 正在回复`). */
export function presenceLabel(presence: Presence, actorName?: string): string {
  const name = actorName?.trim() ?? "";
  const withName = (word: string): string => (name === "" ? word : `${name} ${word}`);
  switch (presence.kind) {
    case "idle":
      return "";
    case "received":
      return withName("正在输入");
    case "thinking":
      return withName(presence.label ?? "思考中");
    case "working": {
      const label = capChars(presence.label ?? "正在处理", WORKING_MAX_CHARS);
      return name === "" ? label : `${name} ${label}`;
    }
    case "replying":
      return withName("正在回复");
    case "waiting": {
      const label = presence.label ?? "等待中";
      return name === "" ? label : `${name} ${label}`;
    }
  }
}

export function presenceDotClass(presence: Presence): string {
  switch (presence.kind) {
    case "idle":
      return "is-idle";
    case "received":
    case "thinking":
    case "replying":
      return "is-thinking";
    case "working":
      return presence.label === "正在压缩" ? "is-busy" : "is-tool";
    case "waiting":
      return "is-waiting";
  }
}

export function presenceToTurnState(presence: Presence): TurnState {
  if (presence.kind === "idle") return "idle";
  if (presence.kind === "waiting") return "waiting_approval";
  return "running";
}

export function presenceToActivity(presence: Presence): BotActivity | null {
  if (presence.kind === "idle") return null;
  const label = presenceLabel(presence);
  const since = presence.since;
  switch (presence.kind) {
    case "received":
      return { kind: "received", label, since };
    case "thinking":
      return { kind: "thinking", label, since };
    case "working":
      if (presence.label === "正在压缩") return { kind: "compacting", label, since };
      return { kind: "tool", label, since };
    case "replying":
      return { kind: "replying", label, since };
    case "waiting":
      if (presence.label === "等你选择") return { kind: "waiting_input", label, since };
      if (presence.label === "等待确认") return { kind: "waiting_approval", label, since };
      return { kind: "waiting_bot", label, since };
  }
}

/**
 * Presence for a conversation, with working labels filled from the running tool
 * when the store only knows `kind: working`.
 */
export function selectPresence(state: ChatState, key: ConversationKey, now = Date.now()): Presence {
  const stored = resolvePresence(state.presence[key], now);
  if (stored.kind !== "working" || stored.label === "正在压缩") return stored;
  const conv = state.conversations[key];
  if (conv === undefined) return stored;
  const tool = runningTool(Object.values(conv.tools));
  if (tool === null) return stored;
  const label = workingLabelFromTool(tool);
  if (label === stored.label) return stored;
  return { ...stored, label };
}

/**
 * Background jobs a chat waits on. A job belongs to the chat it was started from, as a room's turn
 * does: one started in a group to that group, any other to its bot's own chat.
 */
export function jobsOfChat(jobsByBot: ChatState["jobs"], key: ConversationKey): JobView[] {
  if (key.startsWith("room:")) {
    const roomId = key.slice("room:".length);
    return Object.values(jobsByBot).flatMap((jobs) => Object.values(jobs).filter((job) => job.roomId === roomId));
  }
  return Object.values(jobsByBot[key.slice("bot:".length)] ?? {}).filter((job) => job.roomId === undefined);
}

/** Every row's presence for the chat list, a running background job counting as work in progress. */
export function chatListPresence(state: ChatState, now = Date.now()): Record<ConversationKey, Presence> {
  const keys: ConversationKey[] = [
    ...state.bots.map((bot): ConversationKey => `bot:${bot.id}`),
    ...state.rooms.map((room): ConversationKey => `room:${room.id}`),
  ];
  const result: Record<ConversationKey, Presence> = {};
  for (const key of keys) result[key] = presenceWithJobs(selectPresence(state, key, now), jobsOfChat(state.jobs, key));
  return result;
}

/** Same status on screen: a streamed token rebuilds presence objects without changing any of them. */
export function samePresence(a: Presence, b: Presence): boolean {
  return a.kind === b.kind && a.label === b.label && a.botId === b.botId && a.since === b.since && a.until === b.until;
}
