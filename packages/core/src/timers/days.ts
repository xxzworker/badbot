/**
 * Weekday repeats ("工作日 9 点"): no cron syntax, just a day-of-week set.
 * 1 = Monday ... 7 = Sunday. Times are local wall-clock, DST is not modelled.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

const DAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

export type ParseDaysResult =
  | { ok: true; days: number[] }
  | { ok: false; error: string };

/** "1-5", "6,7", "1,3-5" -> sorted unique [1,2,3,4,5]. */
export function parseDays(input: string): ParseDaysResult {
  const text = input.trim();
  if (text === "") {
    return { ok: false, error: "days 不能为空" };
  }
  const days = new Set<number>();
  for (const part of text.split(",")) {
    const token = part.trim();
    if (token === "") {
      return invalidDays(text);
    }
    const range = /^(\d)\s*-\s*(\d)$/.exec(token);
    if (range !== null) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from < 1 || to > 7 || from > to) {
        return invalidDays(text);
      }
      for (let day = from; day <= to; day += 1) days.add(day);
      continue;
    }
    const single = /^\d$/.exec(token);
    if (single === null) {
      return invalidDays(text);
    }
    const day = Number(single[0]);
    if (day < 1 || day > 7) {
      return invalidDays(text);
    }
    days.add(day);
  }
  return { ok: true, days: [...days].sort((a, b) => a - b) };
}

function invalidDays(text: string): ParseDaysResult {
  return {
    ok: false,
    error: `无法识别的星期："${text}"。用 1-5 表示周一到周五，6,7 表示周末（1=周一，7=周日）`,
  };
}

/** JS getDay() -> 1 = Monday ... 7 = Sunday. */
export function weekdayOf(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

export function formatDays(days: number[]): string {
  return days.map((day) => DAY_NAMES[day - 1] ?? String(day)).join("、");
}

/**
 * First allowed weekday at the same local wall-clock time strictly after
 * `now`, walking forward from the day after `prevDueAt`. Missed slots are
 * skipped rather than replayed, like interval repeats.
 */
export function nextDaysDue(prevDueAt: number, days: number[], now: number): number {
  const previous = new Date(prevDueAt);
  const hour = previous.getHours();
  const minute = previous.getMinutes();
  let cursor = new Date(previous.getFullYear(), previous.getMonth(), previous.getDate(), hour, minute, 0, 0);
  for (let step = 0; step < 366 * 2; step += 1) {
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, hour, minute, 0, 0);
    if (!days.includes(weekdayOf(cursor))) continue;
    if (cursor.getTime() > now) return cursor.getTime();
  }
  // Every weekday set is non-empty, so this is unreachable; keep a safe fallback.
  return now + DAY_MS;
}

/**
 * Next allowed weekday at the wall-clock time of `timeOf`, strictly after
 * `now`, searching from today. Used when the owner changes the day set and a
 * nearer slot than the old due date may qualify.
 */
export function nextDaysSlot(timeOf: number, days: number[], now: number): number {
  const reference = new Date(timeOf);
  const hour = reference.getHours();
  const minute = reference.getMinutes();
  const today = new Date(now);
  let cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, 0, 0);
  for (let step = 0; step < 366 * 2; step += 1) {
    if (cursor.getTime() > now && days.includes(weekdayOf(cursor))) return cursor.getTime();
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1, hour, minute, 0, 0);
  }
  return now + DAY_MS;
}
