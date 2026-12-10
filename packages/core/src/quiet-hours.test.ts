import { describe, expect, it } from "vitest";
import { isInQuietHours } from "./quiet-hours.js";

function at(isoLocal: string): Date {
  return new Date(isoLocal);
}

describe("quiet hours", () => {
  it("handles a same-day window", () => {
    const hours = { start: "09:00", end: "12:00" };
    expect(isInQuietHours(hours, at("2026-10-29T08:59:00"))).toBe(false);
    expect(isInQuietHours(hours, at("2026-10-29T09:00:00"))).toBe(true);
    expect(isInQuietHours(hours, at("2026-10-29T11:59:00"))).toBe(true);
    expect(isInQuietHours(hours, at("2026-10-29T12:00:00"))).toBe(false);
  });

  it("handles a window that wraps midnight", () => {
    const hours = { start: "22:00", end: "08:00" };
    expect(isInQuietHours(hours, at("2026-10-29T21:59:00"))).toBe(false);
    expect(isInQuietHours(hours, at("2026-10-29T22:00:00"))).toBe(true);
    expect(isInQuietHours(hours, at("2026-10-30T00:30:00"))).toBe(true);
    expect(isInQuietHours(hours, at("2026-10-30T07:59:00"))).toBe(true);
    expect(isInQuietHours(hours, at("2026-10-30T08:00:00"))).toBe(false);
  });

  it("treats a window whose start equals its end as no window", () => {
    const hours = { start: "09:00", end: "09:00" };
    expect(isInQuietHours(hours, at("2026-10-29T09:00:00"))).toBe(false);
  });
});
