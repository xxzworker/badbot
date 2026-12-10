import { describe, expect, it } from "vitest";
import { addUsage, formatUsage, usageEvent } from "./agent-usage.js";

const claude = (input: number, output: number, cacheRead: number): string =>
  JSON.stringify({
    type: "assistant",
    message: { usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead } },
  });

describe("usageEvent", () => {
  it("reads usage off a Claude assistant event as a per-turn count", () => {
    expect(usageEvent(claude(120, 30, 8_000))).toEqual({
      usage: { input: 120, output: 30, cacheRead: 8_000, cacheWrite: 0 },
      total: false,
    });
  });

  it("treats a Claude result line as the grand total", () => {
    const line = JSON.stringify({ type: "result", usage: { input_tokens: 900, output_tokens: 120 } });
    expect(usageEvent(line)).toEqual({
      usage: { input: 900, output: 120, cacheRead: 0, cacheWrite: 0 },
      total: true,
    });
  });

  it("reads a Codex turn.completed total", () => {
    const line = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20 } });
    expect(usageEvent(line)).toEqual({
      usage: { input: 500, output: 20, cacheRead: 400, cacheWrite: 0 },
      total: true,
    });
  });

  it("ignores anything that is not a JSON event with counts", () => {
    expect(usageEvent("Building...")).toBeUndefined();
    expect(usageEvent("{not json")).toBeUndefined();
    expect(usageEvent(JSON.stringify({ type: "assistant", message: { content: [] } }))).toBeUndefined();
  });
});

describe("addUsage", () => {
  it("adds per-turn counts and lets a total replace them", () => {
    const first = addUsage(undefined, { usage: { input: 10, output: 2, cacheRead: 100, cacheWrite: 0 }, total: false });
    const second = addUsage(first, { usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }, total: false });
    expect(second).toEqual({ input: 15, output: 3, cacheRead: 100, cacheWrite: 0 });
    const total = addUsage(second, { usage: { input: 999, output: 99, cacheRead: 0, cacheWrite: 0 }, total: true });
    expect(total).toEqual({ input: 999, output: 99, cacheRead: 0, cacheWrite: 0 });
  });

  it("formats a short line", () => {
    expect(formatUsage({ input: 12_400, output: 3_100, cacheRead: 40_000, cacheWrite: 0 })).toBe("12.4k in / 3.1k out / 40.0k cached");
    expect(formatUsage({ input: 800, output: 20, cacheRead: 0, cacheWrite: 0 })).toBe("800 in / 20 out");
  });
});
