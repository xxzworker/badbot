import { describe, expect, it } from "vitest";
import { formatDays, nextDaysDue, nextDaysSlot, parseDays, weekdayOf } from "./days.js";

function local(year: number, month: number, day: number, hour = 9, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

describe("parseDays", () => {
  it("expands ranges and comma lists", () => {
    expect(parseDays("1-5")).toEqual({ ok: true, days: [1, 2, 3, 4, 5] });
    expect(parseDays("6,7")).toEqual({ ok: true, days: [6, 7] });
    expect(parseDays("1, 3-5, 3")).toEqual({ ok: true, days: [1, 3, 4, 5] });
  });

  it("rejects malformed or out-of-range sets", () => {
    for (const text of ["", "0", "8", "5-1", "1,,2", "mon", "1-8"]) {
      expect(parseDays(text).ok).toBe(false);
    }
  });

  it("formats a weekday set in Chinese", () => {
    expect(formatDays([1, 5])).toBe("周一、周五");
  });
});

describe("nextDaysDue", () => {
  it("walks from Friday to Monday for a weekday set", () => {
    const friday = local(2027, 1, 15);
    expect(weekdayOf(new Date(friday))).toBe(5);
    expect(nextDaysDue(friday, [1, 2, 3, 4, 5], friday + 60_000)).toBe(local(2027, 1, 18));
  });

  it("stays on the weekend for a weekend set", () => {
    const friday = local(2027, 1, 15);
    expect(nextDaysDue(friday, [6, 7], friday + 60_000)).toBe(local(2027, 1, 16));
  });

  it("crosses several weeks for a single weekday", () => {
    const friday = local(2027, 1, 22);
    expect(nextDaysDue(friday, [1], friday + 60_000)).toBe(local(2027, 1, 25));
  });

  it("keeps the wall-clock time when a run is late", () => {
    const friday = local(2027, 1, 15);
    const mondayMorning = local(2027, 1, 18, 10, 30);
    expect(nextDaysDue(friday, [1, 2, 3, 4, 5], mondayMorning)).toBe(local(2027, 1, 19));
  });

  it("is strictly after now, so an exact slot moves to the next allowed day", () => {
    const monday = local(2027, 1, 18);
    expect(nextDaysDue(monday, [1, 2, 3, 4, 5], monday)).toBe(local(2027, 1, 19));
  });
});

describe("nextDaysSlot", () => {
  it("finds a nearer day than the reference due date", () => {
    const oldDue = local(2027, 1, 25);
    expect(nextDaysSlot(oldDue, [3], local(2027, 1, 18, 8, 0))).toBe(local(2027, 1, 20));
  });

  it("keeps today's slot when it is still ahead", () => {
    const oldDue = local(2027, 1, 25);
    expect(nextDaysSlot(oldDue, [1, 2, 3], local(2027, 1, 18, 8, 0))).toBe(local(2027, 1, 18));
  });

  it("skips today once its wall-clock time has passed", () => {
    const oldDue = local(2027, 1, 25);
    expect(nextDaysSlot(oldDue, [1], local(2027, 1, 18, 10, 0))).toBe(local(2027, 1, 25));
  });
});
