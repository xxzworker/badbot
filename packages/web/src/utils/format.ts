import type { JobView, ToolCallView, TurnState } from "@pibot/protocol";

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

/**
 * The day part of every timestamp in the app, so only one date format exists:
 * "今天" / "昨天" / "10月30日" (plus the weekday on request), with the year first
 * when the date is not from this year.
 */
function formatDay(date: Date, now: Date, withWeekday: boolean): string {
  if (isSameDay(date, now)) return "今天";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(date, yesterday)) return "昨天";
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
  const weekdayName = WEEKDAYS[date.getDay()];
  const weekday = withWeekday && weekdayName !== undefined ? ` ${weekdayName}` : "";
  return date.getFullYear() === now.getFullYear()
    ? `${monthDay}${weekday}`
    : `${date.getFullYear()}年${monthDay}${weekday}`;
}

function clockTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Timestamps inside bubbles and lists: "HH:MM" today, "昨天 HH:MM" yesterday,
 * "10月30日 HH:MM" older. Group and direct chats both go through here.
 */
export function formatTime(epochMs: number, now: number = Date.now()): string {
  if (!epochMs) return "";
  const date = new Date(epochMs);
  const today = new Date(now);
  return isSameDay(date, today) ? clockTime(date) : `${formatDay(date, today, false)} ${clockTime(date)}`;
}

/**
 * Conversation dividers always carry the clock and the weekday:
 * "今天 20:42" / "昨天 19:29" / "10月30日 周五 20:21".
 */
export function formatDividerTime(epochMs: number, now: number = Date.now()): string {
  if (!epochMs) return "";
  const date = new Date(epochMs);
  return `${formatDay(date, new Date(now), true)} ${clockTime(date)}`;
}

/** Modern's day dividers, as Telegram's: one a day, "今天" / "昨天" / "10月30日 周五". */
export function formatDividerDay(epochMs: number, now: number = Date.now()): string {
  return epochMs ? formatDay(new Date(epochMs), new Date(now), true) : "";
}

/** A day divider goes before the first row and wherever the day changes. */
export function needsDayDivider(current: number, previous: number): boolean {
  if (!current) return false;
  return !previous || !isSameDay(new Date(current), new Date(previous));
}

/** The clock alone, for a bubble under a divider that already names its day. */
export function formatClock(epochMs: number): string {
  return epochMs ? clockTime(new Date(epochMs)) : "";
}

/** A quiet stretch inside one conversation gets its own divider, not only a new day. */
export const DIVIDER_GAP_MS = 30 * 60 * 1000;

/** A divider goes before the first row, after a day change, and after a long silence. */
export function needsTimeDivider(current: number, previous: number): boolean {
  if (!current) return false;
  if (!previous) return true;
  if (!isSameDay(new Date(current), new Date(previous))) return true;
  return current - previous >= DIVIDER_GAP_MS;
}

/** Whole days between two calendar dates, unaffected by DST shifts inside them. */
function daysBetween(earlier: Date, later: Date): number {
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((start(later) - start(earlier)) / 86_400_000);
}

/**
 * The chat list's right-hand column, as in Telegram's list: "HH:MM" today, "昨天", the weekday inside
 * the last week, "MM-DD" before that (with the year when it is not this year). The list never shows a
 * clock for an older message: the column is narrow and the day is what the reader looks for there.
 */
export function formatListTime(epochMs: number, now: number = Date.now()): string {
  if (!epochMs) return "";
  const date = new Date(epochMs);
  const today = new Date(now);
  if (isSameDay(date, today)) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(date, yesterday)) return "昨天";
  const days = daysBetween(date, today);
  if (days > 0 && days < 7) return WEEKDAYS[date.getDay()]!;
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return date.getFullYear() === today.getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`;
}

/** Token counts as "18.2k" / "950", for compaction notices. */
export function formatTokenCount(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k` : String(Math.round(tokens));
}

export function formatDuration(startedAt: number, endedAt?: number): string {
  const end = endedAt ?? Date.now();
  const diffMs = Math.max(0, end - startedAt);
  if (diffMs < 1000) {
    return `${diffMs}ms`;
  }
  const sec = (diffMs / 1000).toFixed(1);
  return `${sec}s`;
}

export function formatTurnState(state: TurnState): string {
  switch (state) {
    case "idle":
      return "空闲";
    case "running":
      return "工作中";
    case "waiting_approval":
      return "等待确认";
    default:
      return "未知";
  }
}

export function formatJobStatus(status: JobView["status"]): string {
  switch (status) {
    case "running":
      return "运行中";
    case "succeeded":
      return "已完成";
    case "failed":
      return "已失败";
    case "cancelled":
      return "已取消";
    default:
      return "未知";
  }
}

export function formatToolStatus(status: ToolCallView["status"]): string {
  switch (status) {
    case "running":
      return "执行中";
    case "ok":
      return "已完成";
    case "error":
      return "执行失败";
    case "cancelled":
      return "已取消";
    default:
      return "未知";
  }
}

/**
 * A job's name for the chat. Older shell jobs fell back to their own command as the title, which
 * tells the owner nothing; those read as 后台命令, and the job's dialog still shows the command.
 */
export function jobDisplayTitle(job: { kind: string; title: string; command?: string }): string {
  const title = job.title.trim();
  if (job.kind === "shell" && (title === "" || (job.command ?? "").trim().startsWith(title))) return "后台命令";
  return title;
}
