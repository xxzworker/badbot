import type { UsageRow } from "@pibot/protocol";
import { calendarDateString, shiftCalendarDate } from "../../utils/timezone.js";

/** pi-ai reports uncached input separately from cache reads and writes. */
export function promptTokens(row: UsageRow): number {
  return row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens;
}

export function hitRate(cacheRead: number, prompt: number): string {
  return prompt === 0 ? "—" : `${Math.round((cacheRead / prompt) * 100)}%`;
}

/** 1234 → "1.2k", 1_311_000 → "1.3M"; small numbers stay whole. */
export function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

export function formatCost(usd: number): string {
  return `$${usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

export interface UsageTotals {
  turns: number;
  images: number;
  prompt: number;
  output: number;
  cacheRead: number;
  cost: number;
}

export type UsagePeriod = "today" | "yesterday" | "7" | "month" | "30";

/** Calendar date (YYYY-MM-DD) in the reporting zone. */
export function localDateString(now: number = Date.now(), timeZone?: string): string {
  return calendarDateString(now, timeZone);
}

/** YYYY-MM-DD date string `days` days before `now`. */
export function daysAgoDateString(days: number, now: number = Date.now(), timeZone?: string): string {
  return shiftCalendarDate(localDateString(now, timeZone), -days);
}

/** First day of current month (YYYY-MM-01). */
export function monthStartDateString(now: number = Date.now(), timeZone?: string): string {
  return `${localDateString(now, timeZone).slice(0, 7)}-01`;
}

/** Filter rows by calendar period based on server dates (YYYY-MM-DD). */
export function filterUsageByPeriod(
  rows: ReadonlyArray<UsageRow>,
  period: UsagePeriod,
  now: number = Date.now(),
  timeZone?: string,
): UsageRow[] {
  const today = localDateString(now, timeZone);
  switch (period) {
    case "today":
      return rows.filter((r) => r.date === today);
    case "yesterday": {
      const yesterday = daysAgoDateString(1, now, timeZone);
      return rows.filter((r) => r.date === yesterday);
    }
    case "month": {
      const monthStart = monthStartDateString(now, timeZone);
      return rows.filter((r) => r.date >= monthStart && r.date <= today);
    }
    case "7": {
      const start = daysAgoDateString(6, now, timeZone);
      return rows.filter((r) => r.date >= start && r.date <= today);
    }
    case "30": {
      const start = daysAgoDateString(29, now, timeZone);
      return rows.filter((r) => r.date >= start && r.date <= today);
    }
  }
}

/** True if any row consumed tokens but has $0.00 cost (likely unpriced/custom model). */
export function hasMissingCost(rows: ReadonlyArray<UsageRow>): boolean {
  return rows.some(
    (row) =>
      row.costUsd === 0 &&
      (row.inputTokens > 0 ||
        row.outputTokens > 0 ||
        row.cacheReadTokens > 0 ||
        row.cacheWriteTokens > 0),
  );
}

export interface UsageGroup extends UsageTotals {
  key: string;
}

const EMPTY: UsageTotals = { turns: 0, images: 0, prompt: 0, output: 0, cacheRead: 0, cost: 0 };

function add(totals: UsageTotals, row: UsageRow): UsageTotals {
  return {
    turns: totals.turns + row.turns,
    images: totals.images + row.images,
    prompt: totals.prompt + promptTokens(row),
    output: totals.output + row.outputTokens,
    cacheRead: totals.cacheRead + row.cacheReadTokens,
    cost: totals.cost + row.costUsd,
  };
}

export function sumUsage(rows: ReadonlyArray<UsageRow>): UsageTotals {
  return rows.reduce(add, EMPTY);
}

/** Rows summed per key, biggest token consumer first. */
export function groupUsage(rows: ReadonlyArray<UsageRow>, keyOf: (row: UsageRow) => string): UsageGroup[] {
  const groups = new Map<string, UsageTotals>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, add(groups.get(key) ?? EMPTY, row));
  }
  return [...groups]
    .map(([key, totals]) => ({ key, ...totals }))
    .sort((a, b) => b.prompt + b.output - (a.prompt + a.output));
}

/**
 * One entry per calendar day from the first to the last day (or between explicit startDate and endDate),
 * gaps filled with zeros.
 */
export function usageByDay(
  rows: ReadonlyArray<UsageRow>,
  startDate?: string,
  endDate?: string,
): UsageGroup[] {
  const byDate = new Map(groupUsage(rows, (row) => row.date).map((group) => [group.key, group]));
  const dates = [...byDate.keys()].sort();
  const first = startDate ?? dates[0];
  const last = endDate ?? dates[dates.length - 1];
  if (first === undefined || last === undefined) return [];
  const days: UsageGroup[] = [];
  const end = Date.parse(`${last}T00:00:00Z`);
  for (let time = Date.parse(`${first}T00:00:00Z`); time <= end; time += 86_400_000) {
    const key = new Date(time).toISOString().slice(0, 10);
    days.push(byDate.get(key) ?? { key, ...EMPTY });
  }
  return days;
}
