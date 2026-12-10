import { describe, expect, it } from "vitest";
import type { UsageRow } from "@pibot/protocol";
import {
  compactCount,
  daysAgoDateString,
  filterUsageByPeriod,
  formatCost,
  groupUsage,
  hasMissingCost,
  hitRate,
  localDateString,
  monthStartDateString,
  sumUsage,
  usageByDay,
} from "./usageSummary.js";

function row(over: Partial<UsageRow>): UsageRow {
  return {
    date: "2026-11-08",
    botId: "main",
    model: "m1",
    turns: 1,
    images: 0,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...over,
  };
}

describe("usageSummary", () => {
  it("uses the reporting zone for dates and month boundaries", () => {
    const now = Date.UTC(2026, 10, 1, 0, 30);
    expect(localDateString(now, "America/Los_Angeles")).toBe("2026-10-31");
    expect(monthStartDateString(now, "America/Los_Angeles")).toBe("2026-10-01");
    const rows = [row({ date: "2026-10-31" }), row({ date: "2026-11-01" })];
    expect(filterUsageByPeriod(rows, "today", now, "America/Los_Angeles")).toEqual([rows[0]]);
    expect(filterUsageByPeriod(rows, "month", now, "America/Los_Angeles")).toEqual([rows[0]]);
  });

  it.each([
    [Date.UTC(2026, 2, 9, 4, 30), "2026-03-08"],
    [Date.UTC(2026, 10, 2, 5, 30), "2026-11-01"],
  ])("subtracts calendar days across DST in the reporting zone", (now, yesterday) => {
    expect(daysAgoDateString(1, now, "America/New_York")).toBe(yesterday);
    expect(filterUsageByPeriod([row({ date: yesterday })], "yesterday", now, "America/New_York")).toHaveLength(1);
  });

  it("formats counts and cost compactly", () => {
    expect(compactCount(999)).toBe("999");
    expect(compactCount(1234)).toBe("1.2k");
    expect(compactCount(63_300)).toBe("63k");
    expect(compactCount(1_311_000)).toBe("1.3M");
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(0.8172)).toBe("$0.82");
    expect(hitRate(0, 0)).toBe("—");
    expect(hitRate(82, 100)).toBe("82%");
  });

  it("counts cache reads and writes as prompt tokens", () => {
    const totals = sumUsage([row({ cacheReadTokens: 400, cacheWriteTokens: 10, costUsd: 0.5 }), row({ turns: 2 })]);
    expect(totals).toEqual({ turns: 3, images: 0, prompt: 610, output: 100, cacheRead: 400, cost: 0.5 });
  });

  it("accumulates pictures without turning them into token usage", () => {
    const totals = sumUsage([row({ turns: 0, inputTokens: 0, outputTokens: 0, images: 12 })]);
    expect(totals).toEqual({ turns: 0, images: 12, prompt: 0, output: 0, cacheRead: 0, cost: 0 });
    expect(groupUsage([row({ turns: 0, inputTokens: 0, outputTokens: 0, images: 12 })], (item) => item.model)).toEqual([
      { key: "m1", turns: 0, images: 12, prompt: 0, output: 0, cacheRead: 0, cost: 0 },
    ]);
  });

  it("groups by key with the biggest consumer first", () => {
    const groups = groupUsage(
      [row({ model: "small" }), row({ model: "big", inputTokens: 5000 }), row({ model: "small", date: "2026-11-07" })],
      (r) => r.model,
    );
    expect(groups.map((g) => g.key)).toEqual(["big", "small"]);
    expect(groups[1]?.turns).toBe(2);
  });

  it("fills quiet days between the first and last day", () => {
    const days = usageByDay([row({ date: "2026-11-06" }), row({ date: "2026-11-08" }), row({ date: "2026-11-08" })]);
    expect(days.map((d) => d.key)).toEqual(["2026-11-06", "2026-11-07", "2026-11-08"]);
    expect(days[1]?.turns).toBe(0);
    expect(days[2]?.turns).toBe(2);
    expect(usageByDay([])).toEqual([]);
  });

  it("calculates local date strings relative to a fixed timestamp", () => {
    // 2026-11-09 12:00:00 local time
    const fakeNow = new Date(2026, 10, 9, 12, 0, 0).getTime();
    expect(localDateString(fakeNow)).toBe("2026-11-09");
    expect(daysAgoDateString(1, fakeNow)).toBe("2026-11-08");
    expect(daysAgoDateString(6, fakeNow)).toBe("2026-11-03");
    expect(daysAgoDateString(29, fakeNow)).toBe("2026-10-11");
    expect(monthStartDateString(fakeNow)).toBe("2026-11-01");
  });

  it("filters rows by period", () => {
    const fakeNow = new Date(2026, 10, 9, 12, 0, 0).getTime();
    const rows = [
      row({ date: "2026-11-09", turns: 1 }), // today
      row({ date: "2026-11-08", turns: 2 }), // yesterday
      row({ date: "2026-11-05", turns: 3 }), // within 7 days
      row({ date: "2026-11-01", turns: 4 }), // within month
      row({ date: "2026-10-20", turns: 5 }), // within 30 days
      row({ date: "2026-09-01", turns: 6 }), // older
    ];

    expect(filterUsageByPeriod(rows, "today", fakeNow).map((r) => r.turns)).toEqual([1]);
    expect(filterUsageByPeriod(rows, "yesterday", fakeNow).map((r) => r.turns)).toEqual([2]);
    expect(filterUsageByPeriod(rows, "7", fakeNow).map((r) => r.turns)).toEqual([1, 2, 3]);
    expect(filterUsageByPeriod(rows, "month", fakeNow).map((r) => r.turns)).toEqual([1, 2, 3, 4]);
    expect(filterUsageByPeriod(rows, "30", fakeNow).map((r) => r.turns)).toEqual([1, 2, 3, 4, 5]);
  });

  it("detects unpriced model usage", () => {
    expect(hasMissingCost([row({ costUsd: 0.1, inputTokens: 50 })])).toBe(false);
    expect(hasMissingCost([row({ costUsd: 0, inputTokens: 0, outputTokens: 0 })])).toBe(false);
    expect(hasMissingCost([row({ costUsd: 0, inputTokens: 100 })])).toBe(true);
    expect(hasMissingCost([row({ costUsd: 0, outputTokens: 50 })])).toBe(true);
    expect(hasMissingCost([row({ costUsd: 0, cacheReadTokens: 50 })])).toBe(true);
  });

  it("fills quiet days with explicit startDate and endDate", () => {
    const rows = [row({ date: "2026-11-08" })];
    const days = usageByDay(rows, "2026-11-07", "2026-11-09");
    expect(days.map((d) => d.key)).toEqual(["2026-11-07", "2026-11-08", "2026-11-09"]);
    expect(days[0]?.turns).toBe(0);
    expect(days[1]?.turns).toBe(1);
    expect(days[2]?.turns).toBe(0);
  });
});
