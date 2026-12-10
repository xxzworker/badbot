import { classifyModelFailure } from "./failure.js";
import { defaultRoutineName, routineDisplayName } from "./routine-name.js";
import { formatDays, weekdayOf } from "./timers/days.js";
import { formatWakeupWhen } from "./wakeup-format.js";
import type { Timer, TimerStore } from "./timers/types.js";

export { defaultRoutineName, routineDisplayName } from "./routine-name.js";

export const UPDATE_ROUTINE_TOOL_NAME = "update_routine";

export const LAST_RESULT_MAX = 2000;

export function clipLastResult(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= LAST_RESULT_MAX) return trimmed;
  return `${trimmed.slice(0, LAST_RESULT_MAX - 1)}…`;
}

export function routineJobTitle(timer: { name?: string; note: string }): string {
  return `定时任务：${routineDisplayName(timer)}`;
}

function lateness(dueAt: number, firedAt: number): string {
  const minutes = Math.max(1, Math.round((firedAt - dueAt) / 60_000));
  const by =
    minutes < 60
      ? `${minutes} 分钟`
      : minutes < 48 * 60
        ? `${Math.round(minutes / 60)} 小时`
        : `${Math.round(minutes / 1440)} 天`;
  return `（原定 ${formatWakeupWhen(dueAt)}，晚了 ${by}）`;
}

/** A run that starts this long after its due time says so, so a deferred check is not read as fresh. */
export const LATE_NOTE_MIN_MS = 5 * 60_000;

/** "10月30日 14:05 周五" so the run can judge weekdays and its own deadline. */
function momentLine(at: number): string {
  return `${formatWakeupWhen(at)} ${formatDays([weekdayOf(new Date(at))])}`;
}

/**
 * User message handed to the routine child. The saved prompt is quoted
 * verbatim so the child does not rewrite from memory. `now` is the run's clock;
 * the caller may omit it, and a run that starts well after its due time (quiet
 * hours, a restart) says so by itself.
 */
export function composeRoutineUserPrompt(
  timer: { id: string; name?: string; note: string; dueAt: number },
  opts?: { late?: boolean; firedAt?: number; test?: boolean; now?: number },
): string {
  const name = routineDisplayName(timer);
  const now = opts?.now ?? opts?.firedAt ?? Date.now();
  const lines = [
    `你是定时任务「${name}」这一次的执行者（id=${timer.id}）。这是到点自动触发的，不是用户刚打的字。`,
    `现在：${momentLine(now)}。`,
    "按保存的提示词去做。有变化就写一条给主人看的短结果，说结果本身；没有新情况就只写 NO_REPLY，不要写「没变化」「还在等」。",
    "不要给用户发消息。只能用 update_routine 改或删这一条。",
  ];
  if (opts?.test === true) {
    lines.push("这是用户点的试跑，不要改这条任务的下次时间。");
  } else if (opts?.late === true || now - timer.dueAt >= LATE_NOTE_MIN_MS) {
    lines.push(`这次是补跑${lateness(timer.dueAt, now)}。`);
  }
  const prompt = timer.note.trim() === "" ? "定时检查" : timer.note.trim();
  lines.push("", "---", prompt, "---");
  return lines.join("\n");
}

/** Child system prompt. Short: details live in the saved prompt and the skill. */
export const ROUTINE_CHILD_SYSTEM_PROMPT = [
  "你是定时任务的执行者，不是主机器人。按用户消息里保存的提示词做事。",
  "不能给用户发消息。结果写在最后的回复里交给主机器人。",
  "可以读写记忆。改任务前先 get。只能动你正在跑的这一条。",
  "要什么结果、动谁的东西、以谁的名义说话，照保存的提示词；它没交代的不替主人定，写进结果。",
  "要主人登录、填密钥或付款时，不要假装做到，把要主人做什么写进结果。",
  "同一个连接反复认证失败时，先暂停这一条，再写清要重连什么。",
].join("");

export async function writeTimerLastResult(
  store: TimerStore,
  id: string,
  text: string,
): Promise<void> {
  const current = await store.get(id);
  if (current === undefined) return;
  const clipped = clipLastResult(text);
  if (clipped === "") {
    if (current.lastResult === undefined) return;
    const next: Timer = { ...current };
    delete next.lastResult;
    await store.update(next);
    return;
  }
  await store.update({ ...current, lastResult: clipped });
}

/** Last result left by a run that hit an auth failure and paused the routine. */
const AUTH_PAUSED_PREFIX = "已暂停：";

export interface RoutineFailureRecord {
  /** What the run reports back: the Chinese guidance for auth failures, the raw error otherwise. */
  text: string;
  /** Set when this failure paused the routine; shown to the owner once. */
  pauseNotice?: string;
}

/**
 * Record a failed routine run. An auth failure (bad or missing model key) leaves its guidance as
 * the last result; when the next run fails the same way the routine is paused, since retrying
 * cannot help until the owner fixes the key. After a resume the count starts again.
 */
export async function recordRoutineFailure(
  store: TimerStore,
  id: string,
  error: unknown,
): Promise<RoutineFailureRecord> {
  const failure = classifyModelFailure(error);
  if (failure.category !== "auth") {
    const text = failure.detail === "" ? failure.message : failure.detail;
    await writeTimerLastResult(store, id, text);
    return { text };
  }
  const current = await store.get(id);
  if (current === undefined) return { text: failure.message };
  if (current.lastResult !== failure.message || current.status !== "pending" || current.paused === true) {
    await store.update({ ...current, lastResult: failure.message });
    return { text: failure.message };
  }
  await store.update({ ...current, paused: true, lastResult: `${AUTH_PAUSED_PREFIX}${failure.message}` });
  return {
    text: failure.message,
    pauseNotice: `定时任务「${routineDisplayName(current)}」连续两次因密钥问题失败，已暂停。${failure.message}修好后打开这条定时任务的开关，或让我恢复它。`,
  };
}
