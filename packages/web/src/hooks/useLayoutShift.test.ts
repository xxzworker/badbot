// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_SHIFT_MS, watchLayoutShift } from "./useLayoutShift.js";

class FakeQuery extends EventTarget {
  matches = false;
  constructor(readonly media: string) {
    super();
  }
  set(matches: boolean) {
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
  }
}

describe("layout shift", () => {
  const queries = new Map<string, FakeQuery>();
  const matchMedia = (query: string) => {
    const existing = queries.get(query) ?? new FakeQuery(query);
    queries.set(query, existing);
    return existing as unknown as MediaQueryList;
  };
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    queries.clear();
    stop = watchLayoutShift(document.documentElement, matchMedia);
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  const root = () => document.documentElement;

  it("stays idle until a breakpoint is crossed", () => {
    expect(root().classList.contains("is-layout-shifting")).toBe(false);
    expect(root().dataset["layoutShift"]).toBeUndefined();
  });

  it("marks the direction of the crossing, then clears itself", () => {
    queries.get("(min-width: 926px)")?.set(false);
    expect(root().classList.contains("is-layout-shifting")).toBe(true);
    expect(root().dataset["layoutShift"]).toBe("list-out");

    vi.advanceTimersByTime(LAYOUT_SHIFT_MS);
    expect(root().classList.contains("is-layout-shifting")).toBe(false);
    expect(root().dataset["layoutShift"]).toBeUndefined();
  });

  it("keeps the latest direction per breakpoint and restarts the timer", () => {
    const wide = queries.get("(min-width: 926px)");
    const page = queries.get("(min-width: 769px)");
    wide?.set(false);
    vi.advanceTimersByTime(LAYOUT_SHIFT_MS - 10);
    wide?.set(true);
    expect(root().dataset["layoutShift"]).toBe("list-in");
    // A classic-only breakpoint is ignored by the modern style.
    page?.set(true);
    expect(root().dataset["layoutShift"]).toBe("list-in");

    vi.advanceTimersByTime(LAYOUT_SHIFT_MS - 10);
    expect(root().classList.contains("is-layout-shifting")).toBe(true);
    vi.advanceTimersByTime(10);
    expect(root().classList.contains("is-layout-shifting")).toBe(false);
  });

  it("moves classic on its own breakpoint only", () => {
    root().dataset["uiStyle"] = "classic";
    queries.get("(min-width: 926px)")?.set(false);
    expect(root().classList.contains("is-layout-shifting")).toBe(false);
    queries.get("(min-width: 769px)")?.set(true);
    expect(root().dataset["layoutShift"]).toBe("page");
    delete root().dataset["uiStyle"];
  });
});
