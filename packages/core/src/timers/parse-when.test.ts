import { describe, expect, it } from "vitest";
import {
  MAX_DELAY_MS,
  MIN_DELAY_MS,
  parseDuration,
  parseWhen,
} from "./parse-when.js";

const NOW = Date.UTC(2027, 0, 15, 8, 0, 0);

function ok(input: string, now = NOW, tz?: string): number {
  const result = parseWhen(input, now, tz);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.at;
}

function error(input: string, now = NOW, tz?: string): string {
  const result = parseWhen(input, now, tz);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("expected a parse error");
  }
  return result.error;
}

describe("parseDuration", () => {
  it("parses seconds", () => {
    expect(parseDuration("90s")).toEqual({ ok: true, ms: 90_000 });
  });

  it("parses combined units", () => {
    expect(parseDuration("1h30m")).toEqual({ ok: true, ms: 5_400_000 });
  });

  it("trims surrounding whitespace", () => {
    expect(parseDuration(" 10m ")).toEqual({ ok: true, ms: 600_000 });
  });

  it("allows a zero duration at the duration layer", () => {
    expect(parseDuration("0s")).toEqual({ ok: true, ms: 0 });
  });

  it("rejects unknown text", () => {
    expect(parseDuration("abc").ok).toBe(false);
  });

  it("rejects a trailing amount without a unit", () => {
    expect(parseDuration("1h30").ok).toBe(false);
  });

  it("rejects durations that overflow safe integers", () => {
    const result = parseDuration("999999999999999999999d");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("过大");
    }
  });
});

describe("parseWhen: relative durations", () => {
  it("parses 90s", () => {
    expect(ok("90s")).toBe(NOW + 90_000);
  });

  it("parses 10m", () => {
    expect(ok("10m")).toBe(NOW + 600_000);
  });

  it("parses 2h", () => {
    expect(ok("2h")).toBe(NOW + 7_200_000);
  });

  it("parses 1d", () => {
    expect(ok("1d")).toBe(NOW + 86_400_000);
  });

  it("parses a combined 1h30m", () => {
    expect(ok("1h30m")).toBe(NOW + 5_400_000);
  });

  it("parses a combined 1d2h30m", () => {
    expect(ok("1d2h30m")).toBe(NOW + 86_400_000 + 7_200_000 + 1_800_000);
  });

  it("accepts spaces between tokens", () => {
    expect(ok("1h 30m")).toBe(NOW + 5_400_000);
  });

  it("accepts spaces between amount and unit", () => {
    expect(ok("90 s")).toBe(NOW + 90_000);
  });

  it("accepts uppercase units", () => {
    expect(ok("2H")).toBe(NOW + 7_200_000);
  });

  it("treats 60m as one hour", () => {
    expect(ok("60m")).toBe(NOW + 3_600_000);
  });

  it("ignores surrounding whitespace", () => {
    expect(ok("  15m  ")).toBe(NOW + 900_000);
  });

  it("accepts exactly 10 seconds", () => {
    expect(ok("10s")).toBe(NOW + MIN_DELAY_MS);
  });

  it("rejects 9 seconds", () => {
    expect(error("9s")).toContain("10 秒");
  });

  it("accepts exactly 30 days", () => {
    expect(ok("30d")).toBe(NOW + MAX_DELAY_MS);
  });

  it("rejects 30d1s", () => {
    expect(error("30d1s")).toContain("30 天");
  });

  it("rejects 31d", () => {
    expect(error("31d")).toContain("30 天");
  });

  it("rejects a zero delay", () => {
    expect(error("0s")).toContain("10 秒");
  });

  it("rejects empty input", () => {
    expect(error("")).toContain("不能为空");
  });

  it("rejects plain text", () => {
    expect(error("abc")).toContain("无法识别");
  });

  it("rejects a bare number", () => {
    expect(error("10")).toContain("无法识别");
  });

  it("rejects an unknown unit", () => {
    expect(error("10x")).toContain("无法识别");
  });

  it("rejects a negative duration", () => {
    expect(error("-5m")).toContain("无法识别");
  });

  it("rejects fractional durations", () => {
    expect(error("1.5h")).toContain("无法识别");
  });
});

describe("parseWhen: ISO 8601 with offset", () => {
  it("parses a Z suffix", () => {
    expect(ok("2027-02-01T00:00:00Z")).toBe(Date.UTC(2027, 1, 1, 0, 0, 0));
  });

  it("parses a positive offset", () => {
    expect(ok("2027-02-01T08:00:00+08:00")).toBe(Date.UTC(2027, 1, 1, 0, 0, 0));
  });

  it("parses a negative half-hour offset", () => {
    expect(ok("2027-01-31T18:30:00-05:30")).toBe(
      Date.UTC(2027, 1, 1, 0, 0, 0),
    );
  });

  it("parses fractional seconds", () => {
    expect(ok("2027-02-01T00:00:00.250Z")).toBe(
      Date.UTC(2027, 1, 1, 0, 0, 0, 250),
    );
  });

  it("parses an offset without a colon", () => {
    expect(ok("2027-02-01T08:00:00+0800")).toBe(Date.UTC(2027, 1, 1, 0, 0, 0));
  });

  it("accepts a lowercase z", () => {
    expect(ok("2027-02-01T00:00:00z")).toBe(Date.UTC(2027, 1, 1, 0, 0, 0));
  });

  it("parses an ISO time without seconds", () => {
    expect(ok("2027-02-01T08:00+08:00")).toBe(Date.UTC(2027, 1, 1, 0, 0, 0));
  });

  it("accepts an absolute time exactly 10 seconds ahead", () => {
    expect(ok(new Date(NOW + 10_000).toISOString())).toBe(NOW + 10_000);
  });

  it("rejects an ISO time without an offset", () => {
    expect(error("2027-02-01T00:00:00")).toContain("时区偏移");
  });

  it("rejects an impossible calendar date", () => {
    expect(error("2027-02-30T00:00:00Z")).toContain("无效");
  });

  it("rejects an out-of-range offset", () => {
    expect(error("2027-02-01T00:00:00+25:00")).toContain("偏移");
  });

  it("rejects an absolute time in the past", () => {
    expect(error("2027-01-01T00:00:00Z")).toContain("10 秒");
  });

  it("rejects an absolute time more than 30 days ahead", () => {
    expect(error("2027-03-01T00:00:00Z")).toContain("30 天");
  });
});

describe("parseWhen: local wall clock", () => {
  it("parses wall clock time in UTC", () => {
    expect(ok("2027-02-01 08:00", NOW, "UTC")).toBe(
      Date.UTC(2027, 1, 1, 8, 0, 0),
    );
  });

  it("parses wall clock time in Asia/Shanghai", () => {
    expect(ok("2027-02-01 08:00", NOW, "Asia/Shanghai")).toBe(
      Date.UTC(2027, 1, 1, 0, 0, 0),
    );
  });

  it("parses wall clock time in America/New_York during winter", () => {
    expect(ok("2027-02-01 08:00", NOW, "America/New_York")).toBe(
      Date.UTC(2027, 1, 1, 13, 0, 0),
    );
  });

  it("parses optional seconds", () => {
    expect(ok("2027-02-01 08:00:30", NOW, "UTC")).toBe(
      Date.UTC(2027, 1, 1, 8, 0, 30),
    );
  });

  it("parses single-digit date and hour fields", () => {
    expect(ok("2027-2-1 8:05", NOW, "UTC")).toBe(
      Date.UTC(2027, 1, 1, 8, 5, 0),
    );
  });

  it("falls back to the system timezone", () => {
    expect(ok("2027-02-01 08:00")).toBe(new Date(2027, 1, 1, 8, 0, 0).getTime());
  });

  it("rejects an unknown timezone", () => {
    expect(error("2027-02-01 08:00", NOW, "Not/AZone")).toContain("未知时区");
  });

  it("rejects an impossible local date", () => {
    expect(error("2027-02-30 08:00", NOW, "UTC")).toContain("无效");
  });

  it("rejects an out-of-range local month", () => {
    expect(error("2027-13-01 08:00", NOW, "UTC")).toContain("无效");
  });

  it("rejects a local time in the past", () => {
    expect(error("2027-01-15 08:00:05", NOW + 10_000, "UTC")).toContain(
      "10 秒",
    );
  });

  it("rejects a wall clock time that does not exist across a DST jump", () => {
    expect(
      error("2027-03-14 02:30", NOW, "America/New_York"),
    ).toContain("不存在");
  });

  it("reads a bare time of day as its next occurrence", () => {
    const now = new Date(2027, 0, 15, 8, 0).getTime();
    expect(parseWhen("09:00", now)).toEqual({ ok: true, at: new Date(2027, 0, 15, 9, 0).getTime() });
    expect(parseWhen("07:30", now)).toEqual({ ok: true, at: new Date(2027, 0, 16, 7, 30).getTime() });
    expect(error("25:00", now)).toContain("无效");
  });
});
