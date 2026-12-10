import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { abortableSleep } from "./net.js";

afterEach(() => vi.useRealTimers());

describe("Telegram retry sleep", () => {
  it("removes the abort listener after every completed backoff", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    for (let retry = 0; retry < 12; retry += 1) {
      const sleeping = abortableSleep(1000, controller.signal);
      await vi.advanceTimersByTimeAsync(1000);
      await sleeping;
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    }
  });

  it("clears the timer and listener when polling stops during backoff", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const sleeping = abortableSleep(60_000, controller.signal);
    controller.abort();
    await sleeping;
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
