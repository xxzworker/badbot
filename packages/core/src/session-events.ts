import type { ChatMessage, ContextUsageView, ServerEvent } from "@pibot/protocol";
import type { ModelFailure } from "./failure.js";
import { isAskOutBubbleId } from "./asks/display.js";
import { assertNever } from "./assert-never.js";
import { COMPACTION_TO_MEMORY_SECTION } from "./compaction-summary.js";
import { isAskFollowUp } from "./follow-up.js";
import { stripTimeStamp } from "./steer.js";
import { isMessageUserBubbleId, MESSAGE_USER_TOOL_NAME } from "./tools/message-user.js";
import { ASK_USER_TOOL_NAME } from "./tools/ask-user.js";
import { REQUEST_SECRET_TOOL_NAME } from "./tools/request-secret.js";
import { isJobFollowUp, isWakeupFollowUp } from "./wakeup-format.js";
export { isAbortError, userAbortError } from "./abort.js";

/** Streamed messages whose transcript entry can still be looked up (reactions). */
export const STREAMED_KEEP = 200;

/** Identical consecutive tool calls that stop a runaway turn. */
export const MAX_IDENTICAL_TOOL_CALLS = 6;

/** Model steps (assistant responses) allowed in one agent run. */
export const MAX_STEPS_PER_RUN = 100;

/** Shown in place of another tool round when a run hits the step limit. */
export const STEP_LIMIT_NOTE = "这次步骤用完了，还没做完。回复「继续」我接着做。";

/** Shown when the model stopped at its output limit, so the reply is cut off mid-sentence. */
export const LENGTH_LIMIT_NOTE = "这次回复到了模型的长度上限就停了，没说完。回复「继续」我接着说。";

/**
 * Shown when the owner wrote and the run ended without a word, a card or a reaction for them:
 * an empty final message or a bare NO_REPLY otherwise leaves the message looking unread.
 */
export const NO_REPLY_NOTE = "这次没有生成回复，可以再发一次。";

/**
 * A waiting_bot line for input that waits while the session answers somewhere else: a group turn
 * behind a private run, or the owner's private message behind a group turn. The web shows it as is.
 */
export const BUSY_ELSEWHERE_LABEL = "忙着，稍后回";

/**
 * Result written for a tool call that a process exit left without one. pi's provider layer
 * answers such calls with a bare English "No result provided" on every later request; this says
 * what happened and stays in the transcript. History shows it as cancelled ("中断").
 */
export const INTERRUPTED_TOOL_RESULT_TEXT = "工具执行被中断（服务重启），结果未知，需要时重新检查";

/**
 * Said by the server when a private-chat run starts with tool calls and no visible text, so the
 * owner is not left watching tool steps with no reply. Costs no model round trip.
 */
export const OPENER_TEXT = "好的，我先看一下。";

/** Off: the canned line made every reply open the same way. The model decides how to open. */
export const SERVER_OPENER_ENABLED = false;

/** Tool calls that already show something, or are bookkeeping; they do not trigger the opener. */
export const OPENER_EXEMPT_TOOLS = new Set([
  MESSAGE_USER_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  REQUEST_SECRET_TOOL_NAME,
  "update_plan",
  "memory",
  "update_routine",
]);

/** Owner messages arriving this soon after a busy-time message join it as one steer. */
export const STEER_MERGE_MS = 1_500;

/** Tool-only steps at the start of a private-chat run, with nothing shown yet, before the nudge. */
export const PROGRESS_NUDGE_STEPS = 3;

/** Elapsed silence before an opening nudge fires after at least one tool-only step. */
export const PROGRESS_NUDGE_OPENING_MS = 25_000;

/** Tool-only steps and silence since last visible speech before a mid-run sync nudge. */
export const PROGRESS_NUDGE_MID_STEPS = 6;
export const PROGRESS_NUDGE_MID_MS = 45_000;

/** Maximum mid-run sync nudges per agent run, to avoid turning chat into a play-by-play feed. */
export const PROGRESS_NUDGE_MAX_MID = 3;

/** Tool-only steps before nudging a user-awaited job wakeup ([JOB:done] / [JOB:quiet]). */
export const PROGRESS_NUDGE_JOB_STEPS = 2;

/** Tool-only steps before nudging after a user steer interjection. */
export const PROGRESS_NUDGE_STEER_STEPS = 1;

/** Hidden nudge when the owner has seen nothing yet at the start of a private run. */
export const PROGRESS_NUDGE_TEXT =
  "你已经调用了工具，用户还一句话都没看到。下一步先用 message_user 或正文发一句简短、具体的回应说明正在做什么，再继续；思考和工具状态不算回复。不要提及这条提醒。";

/** Hidden nudge during a long chain after the bot already spoke once. */
export const PROGRESS_NUDGE_MID_TEXT =
  "你已经连续沉默做了一段时间。下一步先用 message_user 或正文简短同步一下当前阶段、发现或遇到的阻碍，再继续；不要报流水账，不要提及这条提醒。";

/** Hidden nudge when the model called a tool right after a user steer without replying first. */
export const PROGRESS_NUDGE_STEER_TEXT =
  "用户刚插了话，你这一步只调了工具还没回话。下一步先用一句话（正文或 message_user）回应用户插话并交代刚才做到哪了，再继续调工具。不要提及这条提醒。";

/** Hidden nudge when a user-awaited job wakeup keeps calling tools without notifying the user. */
export const PROGRESS_NUDGE_JOB_TEXT =
  "后台任务已触发唤醒，用户正在等消息，但你还没发任何更新。下一步先用 message_user 简短说明任务状态和接下来要核对或处理什么，再继续。不要提及这条提醒。";

export const PROGRESS_NUDGE_CUSTOM_TYPE = "progress_reminder";

/**
 * Hidden note added once after every compaction, manual or automatic. A summary is lossy, so it
 * points at session_search so the model knows where to look the older turns up.
 * The bot itself saves the summary's memory candidates: it sees the current memory and the recent
 * turns the summarizer did not, so it can skip what is already stored or was taken back since.
 */
export const COMPACTION_RECALL_REMINDER =
  "更早的对话已压缩成摘要。要原话、决定、ID、路径或报错时，先用 session_search 搜原文，不要凭摘要猜；它搜不到工具输出，机器状态和日志要重新查。" +
  `摘要里如果有「${COMPACTION_TO_MEMORY_SECTION}」，最近的对话没推翻的就用 memory 存下来：[用户] 存 scope=user，[自己] 存 scope=bot。`;

export function stampOrigin(event: ServerEvent, origin: NonNullable<ChatMessage["origin"]>): ServerEvent {
  if (event.type !== "message.start" && event.type !== "message.end") return event;
  if (event.message.role !== "assistant") return event;
  if (event.message.origin !== undefined) return event;
  const message: ChatMessage = { ...event.message, origin };
  if (event.type === "message.start") return { type: "message.start", message };
  return { type: "message.end", botId: event.botId, messageId: event.messageId, message };
}

/** Hide the room prompt echo from the private thread; stamp the rest so the UI can route it. */
export function withRoomId(events: ServerEvent[], roomId: string): ServerEvent[] {
  const out: ServerEvent[] = [];
  for (const event of events) {
    if (event.type === "message.start" || event.type === "message.end") {
      if (event.message.role === "user") continue;
      // message_user is a private bubble even when the turn was started from a room.
      if (isMessageUserBubbleId(event.message.id) || isAskOutBubbleId(event.message.id)) {
        out.push(event);
        continue;
      }
      const message: ChatMessage = { ...event.message, roomId };
      if (event.type === "message.start") {
        out.push({ type: "message.start", message });
      } else {
        out.push({ type: "message.end", botId: event.botId, roomId, messageId: event.messageId, message });
      }
      continue;
    }
    if (event.type === "message.delta") {
      out.push({ ...event, roomId });
      continue;
    }
    if (event.type === "tool.update") {
      out.push({ type: "tool.update", tool: { ...event.tool, roomId } });
      continue;
    }
    if (event.type === "turn.state") {
      out.push({ ...event, roomId });
      continue;
    }
    if (event.type === "model.fallback") {
      out.push({ ...event, roomId });
      continue;
    }
    if (event.type === "bot.activity") {
      const activity = event.activity === null ? null : { ...event.activity, roomId };
      out.push({ type: "bot.activity", botId: event.botId, activity });
      continue;
    }
    if (event.type === "plan.update") {
      continue;
    }
    out.push(event);
  }
  return out;
}

export function usageView(raw: ContextUsageView | undefined): ContextUsageView | undefined {
  if (raw === undefined) return undefined;
  return {
    tokens: raw.tokens,
    contextWindow: raw.contextWindow,
    percent: raw.percent,
  };
}

/**
 * Anything the owner can actually see: assistant text (streamed or final) or a
 * tool card. Hidden bookkeeping tools and empty text do not count.
 */
export function isVisibleEvent(event: ServerEvent): boolean {
  switch (event.type) {
    case "message.start":
    case "message.end":
      return event.message.role === "assistant" && event.message.text.trim() !== "";
    case "message.delta":
      return event.thinking !== true && event.textDelta.trim() !== "";
    case "tool.update":
      return isCardEvent(event);
    case "turn.state":
    case "job.update":
    case "bot.update":
    case "bot.removed":
    case "chat.reset":
    case "silent.turn":
    case "approval.request":
    case "approval.resolved":
    case "ask.request":
    case "ask.resolved":
    case "secret.request":
    case "secret.resolved":
    case "browser.handover":
    case "browser.handover.resolved":
    case "bot.activity":
    case "subagent.activity":
    case "plan.update":
    case "context.update":
    case "message.delivery":
    case "wakeup.update":
    case "context.compacted":
    case "room.update":
    case "room.removed":
    case "room.reset":
    case "model.fallback":
    case "message.reactions":
      return false;
    default:
      return assertNever(event);
  }
}

/** Tool calls the UI renders as their own card (image, job, file change). */
export function isCardEvent(event: ServerEvent): boolean {
  return (
    event.type === "tool.update" &&
    (event.tool.class === "card" || event.tool.class === "deliverable")
  );
}

export type Lane = "interactive" | "autonomous" | "job" | "ask";

export function laneOf(text: string): Lane {
  const unmarked = stripTimeStamp(text);
  if (isAskFollowUp(unmarked)) return "ask";
  if (isJobFollowUp(unmarked)) return "job";
  return isWakeupFollowUp(unmarked) ? "autonomous" : "interactive";
}

export function laneOrigin(lane: Lane): "job" | "wakeup" {
  return lane === "autonomous" ? "wakeup" : "job";
}

/** The owner pressing stop; surfaced as-is so callers can tell it from a failure. */
export function failureError(failure: ModelFailure): Error {
  return new Error(failure.message, { cause: failure.detail });
}

/** Deterministic JSON: the same args in a different key order produce the same string. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "undefined") return "undefined";
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "function" || typeof value === "symbol") return String(value);
    return JSON.stringify(value) ?? String(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export function loopGuardNotice(toolName: string): string {
  return `同一个工具（${toolName}）连续 ${String(MAX_IDENTICAL_TOOL_CALLS)} 次使用了相同参数，已自动停止。可以换个说法再试。`;
}
