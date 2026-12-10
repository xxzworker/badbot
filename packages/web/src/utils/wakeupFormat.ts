import type { WakeupView } from "@pibot/protocol";
import { calendarDateString, dateTimeParts, shiftCalendarDate } from "./timezone.js";

const WEEKDAY_SHORT = ["一", "二", "三", "四", "五", "六", "日"];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** "明天 09:00" / "今天 09:00" / "10月31日 09:00" / "2027年1月3日 09:00". */
export function formatWakeupWhen(at: number, now: number = Date.now(), timeZone?: string): string {
  const date = dateTimeParts(at, timeZone);
  const dateKey = calendarDateString(at, timeZone);
  const today = calendarDateString(now, timeZone);
  const time = `${pad(date.hour)}:${pad(date.minute)}`;
  if (dateKey === today) return `今天 ${time}`;
  if (dateKey === shiftCalendarDate(today, 1)) return `明天 ${time}`;
  const day = `${String(date.month)}月${String(date.day)}日 ${time}`;
  return String(date.year) === today.slice(0, 4)
    ? day
    : `${String(date.year)}年${day}`;
}

/** "工作日" / "每周六、日" / "每天" / "每周" / "每 2 小时" / null for one-shot. */
export function formatRepeat(repeatMs?: number, days?: number[]): string | null {
  if (days !== undefined && days.length > 0) {
    const unique = [...new Set(days)].filter((day) => day >= 1 && day <= 7).sort((a, b) => a - b);
    if (unique.length === 0) return null;
    if (unique.length === 7) return "每天";
    if (unique.length === 5 && unique.every((day, index) => day === index + 1)) return "工作日";
    return `每周${unique.map((day) => WEEKDAY_SHORT[day - 1]!).join("、")}`;
  }
  if (repeatMs === undefined || repeatMs <= 0) return null;
  if (repeatMs === DAY_MS) return "每天";
  if (repeatMs === 7 * DAY_MS) return "每周";
  if (repeatMs % DAY_MS === 0) return `每 ${String(repeatMs / DAY_MS)} 天`;
  if (repeatMs === HOUR_MS) return "每小时";
  if (repeatMs % HOUR_MS === 0) return `每 ${String(repeatMs / HOUR_MS)} 小时`;
  if (repeatMs === MINUTE_MS) return "每分钟";
  if (repeatMs % MINUTE_MS === 0) return `每 ${String(repeatMs / MINUTE_MS)} 分钟`;
  return "重复";
}

export function formatWakeupRepeat(wakeup: Pick<WakeupView, "repeatMs" | "days">): string | null {
  return formatRepeat(wakeup.repeatMs, wakeup.days);
}

/** "HH:MM" of a timestamp, used to seed the edit form. */
export function timeInputValue(at: number, timeZone?: string): string {
  const date = dateTimeParts(at, timeZone);
  return `${pad(date.hour)}:${pad(date.minute)}`;
}

/** "YYYY-MM-DDTHH:MM" for an <input type="datetime-local">. */
export function datetimeLocalValue(at: number, timeZone?: string): string {
  return `${calendarDateString(at, timeZone)}T${timeInputValue(at, timeZone)}`;
}

/** Server-zone wall clock, as seeded above; the server also uses it to anchor weekday repeats. */
export function toWakeupAt(datetimeLocal: string): string {
  return datetimeLocal.replace("T", " ").slice(0, 16);
}

/** Weekday toggles are 1=Monday ... 7=Sunday, matching WakeupView.days. */
export const WEEKDAYS: Array<{ value: number; label: string }> = WEEKDAY_SHORT.map(
  (label, index) => ({ value: index + 1, label }),
);
