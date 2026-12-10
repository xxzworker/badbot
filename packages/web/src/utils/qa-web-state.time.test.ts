import { describe, expect, it } from "vitest";
import { DIVIDER_GAP_MS, formatDividerTime, formatListTime, formatTime, needsTimeDivider } from "./format.js";

/**
 * qa-web-state: day words, list column and dividers around midnight, the new year, a clock that
 * disagrees with the server, and daylight saving.
 *
 * Every timestamp is built from local parts or from an explicit epoch, never from a bare
 * "1 day = 86_400_000 ms", so the expectations hold in any zone. The DST block pins the process
 * timezone (Node reads process.env.TZ per Date operation) and is skipped on a runtime that
 * ignores it.
 */

const previousTz = process.env.TZ;

function inZone<T>(tz: string, run: () => T): T {
  process.env.TZ = tz;
  try {
    return run();
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
}

// Does this runtime honour a timezone change after startup? Checked once, then restored.
const TZ_CHANGES_AT_RUNTIME = inZone("UTC", () => new Date(Date.UTC(2026, 0, 1, 0, 0)).getHours() === 0);

describe("across midnight and across the year", () => {
  const now = new Date(2026, 0, 1, 0, 30).getTime();

  it("calls last night 昨天 for one day word, and the year before that gets its year", () => {
    expect(formatTime(new Date(2025, 11, 31, 23, 59).getTime(), now)).toBe("昨天 23:59");
    expect(formatTime(new Date(2025, 11, 31, 22, 0).getTime(), new Date(2026, 0, 2, 10, 0).getTime())).toBe(
      "2025年12月31日 22:00",
    );
    expect(formatDividerTime(new Date(2025, 11, 30, 8, 5).getTime(), new Date(2026, 0, 3, 9, 0).getTime())).toBe(
      "2025年12月30日 周二 08:05",
    );
  });

  it("draws a divider when the day changes, even one minute apart", () => {
    expect(needsTimeDivider(new Date(2026, 0, 1, 0, 1).getTime(), new Date(2025, 11, 31, 23, 59).getTime())).toBe(true);
    // Two rows inside the same late night, a normal back and forth: no divider.
    expect(needsTimeDivider(new Date(2025, 11, 31, 23, 59).getTime(), new Date(2025, 11, 31, 23, 40).getTime())).toBe(
      false,
    );
  });

  it("keeps the list column in whole calendar days, with the year only when it is not this year", () => {
    const day = new Date(2026, 0, 8, 9, 0).getTime();
    // 2 days back: the weekday, no year, even though the message is from another year.
    expect(formatListTime(new Date(2025, 11, 31, 23, 59).getTime(), new Date(2026, 0, 2, 10, 0).getTime())).toBe(
      "周三",
    );
    // 8 days back: the date, and it carries the year it belongs to.
    expect(formatListTime(new Date(2025, 11, 31, 23, 59).getTime(), day)).toBe("2025-12-31");
    expect(formatListTime(new Date(2026, 0, 1, 8, 0).getTime(), day)).toBe("01-01");
  });
});

describe("calendar days, not 24-hour blocks", () => {
  it.skipIf(!TZ_CHANGES_AT_RUNTIME)("draws a divider across the repeated hour of a fall-back night", () => {
    inZone("America/New_York", () => {
      // 01:10 EDT -> 01:35 EST: 25 minutes on the clock, 85 minutes of real time.
      const prev = Date.UTC(2026, 10, 1, 5, 10);
      const current = prev + 85 * 60_000;
      expect(new Date(current).getHours()).toBe(1);
      expect(new Date(prev).getHours()).toBe(1);
      expect(current - prev).toBeGreaterThan(DIVIDER_GAP_MS);
      expect(needsTimeDivider(current, prev)).toBe(true);
    });
  });

  it.skipIf(!TZ_CHANGES_AT_RUNTIME)("draws no divider for a short gap across the skipped hour of a spring-forward night", () => {
    inZone("America/New_York", () => {
      // 01:50 EST -> 03:10 EDT: 20 minutes of real time, 80 minutes on the clock.
      const prev = Date.UTC(2026, 2, 8, 6, 50);
      const current = Date.UTC(2026, 2, 8, 7, 10);
      expect(current - prev).toBeLessThan(DIVIDER_GAP_MS);
      expect(needsTimeDivider(current, prev)).toBe(false);
      expect(formatTime(current, current)).toBe("03:10");
      expect(formatDividerTime(current, current)).toBe("今天 03:10");
    });
  });

  it.skipIf(!TZ_CHANGES_AT_RUNTIME)("counts a week in calendar days even when DST shortened the interval", () => {
    inZone("America/New_York", () => {
      // Mar 3 20:00 EST -> Mar 10 00:30 EDT: 7 calendar days but only 6.15 days of real time.
      const now = Date.UTC(2026, 2, 10, 4, 30);
      const message = Date.UTC(2026, 2, 4, 1, 0);
      expect((now - message) / 86_400_000).toBeLessThan(6.5);
      expect(formatListTime(message, now)).toBe("03-03");
      // Six calendar days back is still inside the week, so it shows the weekday.
      expect(formatListTime(message, Date.UTC(2026, 2, 9, 4, 30))).toBe("周二");
    });
  });

  it.skipIf(!TZ_CHANGES_AT_RUNTIME)("renders the same epoch in the browser's own timezone", () => {
    // 23:00 and 02:00 UTC the next night: one day apart in UTC, the same evening in New York.
    const at = Date.UTC(2026, 10, 2, 23, 0);
    const now = Date.UTC(2026, 10, 3, 2, 0);
    expect(inZone("UTC", () => formatTime(at, now))).toBe("昨天 23:00");
    expect(inZone("America/New_York", () => formatTime(at, now))).toBe("18:00");
    expect(inZone("Asia/Shanghai", () => formatTime(at, now))).toBe("07:00");
    expect(inZone("UTC", () => formatListTime(at, now))).toBe("昨天");
    expect(inZone("America/New_York", () => formatListTime(at, now))).toBe("18:00");
  });
});

describe("a timestamp from the future (server clock ahead of this browser)", () => {
  // Not a bug, just the behaviour that has to stay stable: the day is taken from the timestamp
  // itself, so a message stamped tomorrow never reads 今天 or 昨天.
  it("shows its own date instead of a day word", () => {
    const now = new Date(2026, 10, 2, 15, 30).getTime();
    const future = new Date(2026, 10, 3, 9, 0).getTime();
    expect(formatTime(future, now)).toBe("11月3日 09:00");
    expect(formatDividerTime(future, now)).toBe("11月3日 周二 09:00");
    expect(formatListTime(future, now)).toBe("11-03");
  });
});
