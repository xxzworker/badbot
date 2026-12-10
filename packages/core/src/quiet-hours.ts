import type { QuietHours } from "@pibot/protocol";

/**
 * Quiet hours: the window the owner does not want to be woken in.
 *
 * Only `isInQuietHours` is used. The routine runtime builds the scheduler's
 * `canFire` from it (packages/server/src/runtime/routines.ts), so a timer that
 * comes due inside the window is left pending and the scheduler defers the whole
 * batch until the window ends. There is no second path that rewrites dueAt.
 */

const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function minutesOf(hhmm: string): number | undefined {
  const match = HH_MM.exec(hhmm);
  if (match === null) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** True when `at` falls inside the window. A window may wrap midnight. */
export function isInQuietHours(hours: QuietHours, at: Date): boolean {
  const start = minutesOf(hours.start);
  const end = minutesOf(hours.end);
  if (start === undefined || end === undefined || start === end) return false;
  const current = at.getHours() * 60 + at.getMinutes();
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}
