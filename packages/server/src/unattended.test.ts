import { describe, expect, it } from "vitest";
import { createUnattendedGuard } from "./unattended.js";

describe("createUnattendedGuard", () => {
  it("allows up to the limit per bot, tells the owner once, and resets the next day", () => {
    let now = new Date(2026, 9, 30, 9, 0).getTime();
    const told: string[] = [];
    const guard = createUnattendedGuard({
      limit: () => 2,
      now: () => now,
      onLimit: (botId) => told.push(botId),
    });

    expect(guard.take("a")).toBe(true);
    expect(guard.take("a")).toBe(true);
    expect(guard.allowed("a")).toBe(false);
    expect(guard.take("a")).toBe(false);
    expect(told).toEqual(["a"]);
    // other bots have their own count
    expect(guard.take("b")).toBe(true);

    now = new Date(2026, 9, 31, 0, 1).getTime();
    expect(guard.allowed("a")).toBe(true);
    expect(guard.take("a")).toBe(true);
  });

  it("reads the limit on every call so a raised limit applies at once", () => {
    let limit = 1;
    const guard = createUnattendedGuard({ limit: () => limit, now: () => 0, onLimit: () => undefined });
    expect(guard.take("a")).toBe(true);
    expect(guard.take("a")).toBe(false);
    limit = 3;
    expect(guard.take("a")).toBe(true);
  });
});
