import type { WakeupView } from "@pibot/protocol";
import { routineDisplayName } from "./routine-name.js";
import { fenceUntrusted } from "./untrusted.js";
import type { FireBatch } from "./timers/scheduler.js";
import type { Timer } from "./timers/types.js";

export const WAKEUP_FOLLOWUP_PREFIX = "[WAKEUP] ";
/** Job finished (success, failure, or cancel). */
export const JOB_DONE_PREFIX = "[JOB:done] ";
/** A running job printed nothing for a long time; its bot takes one look. */
export const JOB_QUIET_PREFIX = "[JOB:quiet] ";
/** Job was still running when the process died. */
export const JOB_UNKNOWN_PREFIX = "[JOB:unknown] ";
/** A scheduled routine's child finished. Silence is allowed. */
export const JOB_ROUTINE_PREFIX = "[JOB:routine] ";
/** Same as JOB_DONE_PREFIX; older tests and notes used a bare [JOB] tag. */
export const JOB_FOLLOWUP_PREFIX = JOB_DONE_PREFIX;

export const ROUTINE_JOB_DELIVERY_RULE =
  "这是你自己的定时任务跑出来的，用户没在等。按保存的提示词最后一行「交给谁」处理：只有真正有变化、有新的可行动结果、或用户必须知道的阻碍时，才对用户说一次；说结果本身，一条短消息，不写过程。没变化、没新内容、仍在等，整条回复只写 NO_REPLY，不要发「还在等」「没变化」。";

/** Short in-turn reminder appended to [JOB:done] notes so the bot tells the waiting owner before multi-step follow-up. */
export const JOB_DONE_DELIVERY_HINT =
  "结果直接可用就直接汇报；要多步复查或继续处理，先用 message_user 告诉用户任务已结束及接下来要核对什么。";

/** Autonomous lanes (wakeup, heartbeat, external event) share one trigger. */
export function isWakeupFollowUp(text: string): boolean {
  return text.startsWith(WAKEUP_FOLLOWUP_PREFIX) || text.startsWith("[WAKEUP]") || isExternalEventFollowUp(text);
}

export function isJobFollowUp(text: string): boolean {
  return text.startsWith("[JOB]") || text.startsWith("[JOB:");
}

export function isRoutineFollowUp(text: string): boolean {
  return text.startsWith(JOB_ROUTINE_PREFIX) || text.startsWith("[JOB:routine]");
}

function clipLine(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

/**
 * A log line drawn only to divide output (---, ====, ─────, * * *). As the line an owner reads
 * after "已完成：" it says nothing, and on a phone it was one unbreakable run wider than the screen.
 */
export function isSeparatorLine(line: string): boolean {
  return /^[\s\-=_*~#+.·•|:<>\u2500-\u257f\u2010-\u2015]+$/u.test(line);
}

function lastLogLine(log: string): string | undefined {
  const lines = log
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !isSeparatorLine(line));
  const last = lines.at(-1);
  return last === undefined || last === "" ? undefined : last;
}

/**
 * Second line of a [JOB:*] note: the ids and the log a bot needs to look further (check_job,
 * resume), which the conversation may no longer hold after a compaction.
 */
export function jobMetaLine(input: { id: string; machine?: string | undefined; logPath?: string | undefined; timerId?: string | undefined }): string {
  return [
    `任务 ${input.id}`,
    input.timerId === undefined ? undefined : `定时任务 ${input.timerId}`,
    input.machine === undefined ? undefined : `在 ${input.machine}`,
    input.logPath === undefined ? undefined : `完整日志 ${input.logPath}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ");
}

export function isJobMetaLine(line: string): boolean {
  return /^任务 [A-Za-z0-9-]+(?: · |$)/.test(line.trim());
}

/** Parent-bot follow-up after a routine child job ends. */
export function formatRoutineJobFollowUp(input: {
  title: string;
  status: "succeeded" | "failed" | "cancelled" | "unknown" | "running";
  log: string;
  /** The jobMetaLine, so the bot can pause or edit the routine without guessing which one. */
  meta?: string;
}): string {
  const name = input.title.replace(/^定时任务：/, "").trim() || "定时任务";
  const outcome =
    input.status === "succeeded" ? "完成" : input.status === "cancelled" ? "已取消" : "失败";
  const header = `${JOB_ROUTINE_PREFIX}定时任务「${name}」结束（${outcome}）`;
  let blocker: string | undefined;
  if (input.status !== "succeeded" && input.status !== "cancelled") {
    blocker = `阻碍：${clipLine(lastLogLine(input.log) ?? "子代理出错", 80)}`;
  }
  const body = input.log.trim();
  return [header, input.meta, blocker, body === "" ? undefined : body, ROUTINE_JOB_DELIVERY_RULE]
    .filter((line): line is string => line !== undefined && line !== "")
    .join("\n");
}

export function formatWakeupWhen(at: number): string {
  const date = new Date(at);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${month}月${day}日 ${hh}:${mm}`;
}

export function timerToWakeupView(timer: Timer): WakeupView {
  const view: WakeupView = {
    id: timer.id,
    botId: timer.botId,
    at: timer.dueAt,
    note: timer.note,
    name: routineDisplayName(timer),
    createdAt: timer.createdAt,
  };
  if (timer.repeatMs !== undefined) view.repeatMs = timer.repeatMs;
  if (timer.days !== undefined && timer.days.length > 0) view.days = [...timer.days];
  if (timer.paused === true) view.paused = true;
  if (timer.lastFiredAt !== undefined) view.lastFiredAt = timer.lastFiredAt;
  if (timer.lastError !== undefined && timer.lastError !== "") view.lastError = timer.lastError;
  if (timer.lastErrorAt !== undefined) view.lastErrorAt = timer.lastErrorAt;
  if (timer.lastResult !== undefined && timer.lastResult !== "") view.lastResult = timer.lastResult;
  return view;
}

export function pendingWakeups(timers: Timer[]): WakeupView[] {
  return timers.filter((timer) => timer.status === "pending").map(timerToWakeupView);
}

/** "（原定 10月30日 08:00，晚了 3 小时）" so the bot does not treat a stale reminder as fresh. */
function lateness(batch: FireBatch): string {
  if (batch.firedAt === undefined || batch.timers.length === 0) return "";
  const dueAt = Math.min(...batch.timers.map((timer) => timer.dueAt));
  const minutes = Math.max(1, Math.round((batch.firedAt - dueAt) / 60_000));
  const by =
    minutes < 60 ? `${minutes} 分钟` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} 小时` : `${Math.round(minutes / 1440)} 天`;
  return `（原定 ${formatWakeupWhen(dueAt)}，晚了 ${by}）`;
}

/** A heartbeat is just a recurring wakeup: silent unless there is something new. */
const HEARTBEAT_NOTE = "只在有新情况或需要用户决定时说话；没有就只回复 NO_REPLY。";

export function formatWakeupFollowUp(batch: FireBatch): string {
  const notes = batch.timers.map((timer) => timer.note.trim()).filter((note) => note !== "");
  const joined = notes.length > 0 ? notes.join("；") : "定时检查";
  const line = batch.late ? `${WAKEUP_FOLLOWUP_PREFIX}补发${lateness(batch)}：${joined}` : `${WAKEUP_FOLLOWUP_PREFIX}${joined}`;
  const allRecurring = batch.timers.every(
    (timer) => timer.repeatMs !== undefined || (timer.days !== undefined && timer.days.length > 0),
  );
  return allRecurring ? `${line}\n${HEARTBEAT_NOTE}` : line;
}

/** Owner-triggered run: same note, does not move dueAt. Stay quiet if there is nothing to say. */
export function formatWakeupTestFollowUp(note: string): string {
  const body = note.trim() === "" ? "定时检查" : note.trim();
  return `${WAKEUP_FOLLOWUP_PREFIX}试跑：${body}\n${HEARTBEAT_NOTE}`;
}

export const EXTERNAL_EVENT_PREFIX = "[外部事件";

/** Webhook bodies are untrusted data: fenced like every other outside content. */
export function formatExternalEvent(source: string, body: string): string {
  const cleanSource = source.replace(/[\r\n\t]/g, " ").trim().slice(0, 40) || "webhook";
  const safeBody = body.replace(/\r\n/g, "\n").slice(0, 16 * 1024);
  return [`${EXTERNAL_EVENT_PREFIX} · ${cleanSource}]`, fenceUntrusted(`webhook:${cleanSource}`, safeBody)].join("\n");
}

export function isExternalEventFollowUp(text: string): boolean {
  return text.startsWith(EXTERNAL_EVENT_PREFIX);
}

export function nextWakeupAtOf(timers: Timer[]): number | undefined {
  let next: number | undefined;
  for (const timer of timers) {
    if (timer.status !== "pending" || timer.paused === true) continue;
    if (next === undefined || timer.dueAt < next) next = timer.dueAt;
  }
  return next;
}
