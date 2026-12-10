import { describe, expect, it } from "vitest";
import {
  datetimeLocalValue,
  formatRepeat,
  formatWakeupWhen,
  toWakeupAt,
} from "./wakeupFormat.js";

const NOON = new Date(2026, 9, 30, 12, 0, 0).getTime();

describe("formatWakeupWhen", () => {
  it("uses the configured zone for the clock and the calendar day", () => {
    const now = Date.UTC(2026, 10, 17, 23, 30);
    expect(formatWakeupWhen(Date.UTC(2026, 10, 18, 1), now, "Asia/Shanghai")).toBe("今天 09:00");
    expect(formatWakeupWhen(Date.UTC(2026, 10, 18, 16), now, "Asia/Shanghai")).toBe("明天 00:00");
    expect(formatWakeupWhen(Date.UTC(2027, 0, 1, 1), Date.UTC(2026, 11, 31, 23), "America/New_York")).toBe("今天 20:00");
  });

  it.each([
    [Date.UTC(2026, 2, 8, 4, 30), Date.UTC(2026, 2, 8, 16)],
    [Date.UTC(2026, 10, 1, 4, 30), Date.UTC(2026, 10, 2, 17)],
  ])("uses calendar tomorrow in the configured zone across DST", (now, tomorrow) => {
    expect(formatWakeupWhen(tomorrow, now, "America/New_York")).toBe("明天 12:00");
  });

  it.each([
    ["spring-forward", Date.UTC(2026, 2, 8, 4, 30), Date.UTC(2026, 2, 8, 16)],
    ["fall-back", Date.UTC(2026, 10, 1, 4, 30), Date.UTC(2026, 10, 2, 17)],
  ] as const)("labels tomorrow by calendar date across %s", (_name, now, tomorrow) => {
    const previous = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      expect(formatWakeupWhen(tomorrow, now)).toBe("明天 12:00");
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("labels today and tomorrow by clock time", () => {
    expect(formatWakeupWhen(new Date(2026, 9, 30, 9, 0).getTime(), NOON)).toBe("今天 09:00");
    expect(formatWakeupWhen(new Date(2026, 9, 31, 9, 5).getTime(), NOON)).toBe("明天 09:05");
  });

  it("uses month/day for later dates in the same year", () => {
    expect(formatWakeupWhen(new Date(2026, 10, 3, 18, 30).getTime(), NOON)).toBe("11月3日 18:30");
  });

  it("includes the year when it differs", () => {
    expect(formatWakeupWhen(new Date(2027, 0, 3, 8, 0).getTime(), NOON)).toBe("2027年1月3日 08:00");
  });
});

describe("formatRepeat", () => {
  it("returns null for a one-shot wakeup", () => {
    expect(formatRepeat()).toBeNull();
    expect(formatRepeat(0)).toBeNull();
  });

  it("formats weekday sets", () => {
    expect(formatRepeat(undefined, [1, 2, 3, 4, 5])).toBe("工作日");
    expect(formatRepeat(undefined, [6, 7])).toBe("每周六、日");
    expect(formatRepeat(undefined, [6])).toBe("每周六");
    expect(formatRepeat(undefined, [1, 2, 3, 4, 5, 6, 7])).toBe("每天");
  });

  it("formats fixed intervals", () => {
    expect(formatRepeat(86_400_000)).toBe("每天");
    expect(formatRepeat(7 * 86_400_000)).toBe("每周");
    expect(formatRepeat(2 * 86_400_000)).toBe("每 2 天");
    expect(formatRepeat(3_600_000)).toBe("每小时");
    expect(formatRepeat(2 * 3_600_000)).toBe("每 2 小时");
  });
});

describe("datetime helpers", () => {
  it("seeds wall-clock fields in an explicit zone including fractional offsets", () => {
    expect(datetimeLocalValue(Date.UTC(2026, 10, 17, 23, 30), "Asia/Kolkata")).toBe("2026-11-18T05:00");
    expect(datetimeLocalValue(Date.UTC(2026, 10, 1, 6, 30), "America/New_York")).toBe("2026-11-01T01:30");
  });

  it("round-trips a datetime-local value to the API format", () => {
    const at = new Date(2026, 9, 30, 9, 0).getTime();
    expect(datetimeLocalValue(at)).toBe("2026-10-30T09:00");
    expect(toWakeupAt("2026-10-30T09:00")).toBe("2026-10-30 09:00");
  });
});
