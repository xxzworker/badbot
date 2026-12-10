import { describe, expect, it } from "vitest";
import { DIVIDER_GAP_MS, formatClock, formatDividerDay, formatDividerTime, formatListTime, formatTime, needsDayDivider, needsTimeDivider } from "./format.js";

describe("formatTime", () => {
  // Local-time constructors so the test does not depend on the machine's timezone.
  const now = new Date(2026, 10, 2, 15, 30).getTime();

  it("shows only HH:MM for today", () => {
    expect(formatTime(new Date(2026, 10, 2, 9, 5).getTime(), now)).toBe("09:05");
  });

  it("says 昨天 for the previous calendar day, even just before midnight", () => {
    expect(formatTime(new Date(2026, 10, 1, 23, 58).getTime(), now)).toBe("昨天 23:58");
  });

  it("shows the Chinese month and day, never a hyphen, for anything older", () => {
    expect(formatTime(new Date(2026, 9, 30, 8, 0).getTime(), now)).toBe("10月30日 08:00");
    expect(formatTime(new Date(2026, 0, 3, 18, 7).getTime(), now)).toBe("1月3日 18:07");
  });

  it("keeps the year when the message is from an earlier year", () => {
    expect(formatTime(new Date(2025, 11, 31, 23, 5).getTime(), now)).toBe("2025年12月31日 23:05");
  });

  it("returns an empty string for a missing timestamp", () => {
    expect(formatTime(0, now)).toBe("");
  });
});

describe("formatDividerTime", () => {
  const now = new Date(2026, 10, 2, 15, 30).getTime();

  it("puts the clock on today and yesterday, without a weekday", () => {
    expect(formatDividerTime(new Date(2026, 10, 2, 9, 5).getTime(), now)).toBe("今天 09:05");
    expect(formatDividerTime(new Date(2026, 10, 1, 19, 29).getTime(), now)).toBe("昨天 19:29");
  });

  it("adds the weekday once the day word is gone", () => {
    expect(formatDividerTime(new Date(2026, 9, 30, 20, 21).getTime(), now)).toBe("10月30日 周五 20:21");
  });

  it("adds the year before the month for an earlier year", () => {
    expect(formatDividerTime(new Date(2025, 9, 30, 20, 21).getTime(), now)).toBe("2025年10月30日 周四 20:21");
  });

  it("returns an empty string for a missing timestamp", () => {
    expect(formatDividerTime(0, now)).toBe("");
  });
});

describe("needsTimeDivider", () => {
  const at = (hour: number, minute: number): number => new Date(2026, 10, 2, hour, minute).getTime();

  it("marks the first row and a new day", () => {
    expect(needsTimeDivider(at(9, 0), 0)).toBe(true);
    expect(needsTimeDivider(at(0, 5), new Date(2026, 10, 1, 23, 50).getTime())).toBe(true);
  });

  it("marks a silence of half an hour inside the same day", () => {
    expect(needsTimeDivider(at(10, 30), at(10, 0))).toBe(true);
    expect(needsTimeDivider(at(10, 30) + 1, at(10, 0))).toBe(true);
    expect(DIVIDER_GAP_MS).toBe(30 * 60 * 1000);
  });

  it("stays quiet for a normal back and forth", () => {
    expect(needsTimeDivider(at(10, 29), at(10, 0))).toBe(false);
    expect(needsTimeDivider(at(10, 1), at(10, 0))).toBe(false);
  });

  it("draws nothing for a row without a timestamp", () => {
    expect(needsTimeDivider(0, at(10, 0))).toBe(false);
  });
});

describe("formatListTime", () => {
  // 2026-11-02 is a Monday; the list column drops the clock once the day is not today.
  const now = new Date(2026, 10, 2, 15, 30).getTime();

  it("shows HH:MM for today", () => {
    expect(formatListTime(new Date(2026, 10, 2, 9, 5).getTime(), now)).toBe("09:05");
    expect(formatListTime(new Date(2026, 10, 2, 0, 0).getTime(), now)).toBe("00:00");
  });

  it("says 昨天 without a clock", () => {
    expect(formatListTime(new Date(2026, 10, 1, 23, 58).getTime(), now)).toBe("昨天");
  });

  it("shows the weekday for the days before that, within a week", () => {
    expect(formatListTime(new Date(2026, 9, 31, 7, 0).getTime(), now)).toBe("周六");
    expect(formatListTime(new Date(2026, 9, 30, 19, 5).getTime(), now)).toBe("周五");
    expect(formatListTime(new Date(2026, 9, 28, 8, 0).getTime(), now)).toBe("周三");
  });

  it("shows MM-DD once the message is a week old", () => {
    expect(formatListTime(new Date(2026, 9, 26, 23, 0).getTime(), now)).toBe("10-26");
    expect(formatListTime(new Date(2026, 8, 1, 8, 0).getTime(), now)).toBe("09-01");
  });

  it("keeps the year for another year", () => {
    expect(formatListTime(new Date(2025, 11, 31, 23, 0).getTime(), now)).toBe("2025-12-31");
  });

  it("returns an empty string for a missing timestamp", () => {
    expect(formatListTime(0, now)).toBe("");
  });
});

describe("day dividers", () => {
  const now = new Date(2026, 10, 13, 9, 0).getTime();
  const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 0).getTime();

  it("divide only where the day changes", () => {
    expect(needsDayDivider(at(13, 8), 0)).toBe(true);
    expect(needsDayDivider(at(13, 8), at(13, 1))).toBe(false);
    expect(needsDayDivider(at(13, 0), at(12, 23))).toBe(true);
  });

  it("name the day, with the weekday when it is older than yesterday", () => {
    expect(formatDividerDay(at(13, 8), now)).toBe("今天");
    expect(formatDividerDay(at(12, 8), now)).toBe("昨天");
    expect(formatDividerDay(at(10, 8), now)).toBe("11月10日 周二");
  });

  it("leave the bubble only the clock", () => {
    expect(formatClock(at(12, 21))).toBe("21:00");
  });
});
