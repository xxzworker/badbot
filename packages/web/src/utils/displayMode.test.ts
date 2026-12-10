import { afterEach, describe, expect, it, vi } from "vitest";
import { DISPLAY_MODE_KEY, readDisplayMode, writeDisplayMode } from "./displayMode.js";

function stubStorage(): Map<string, string> {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  });
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  return data;
}

afterEach(() => vi.unstubAllGlobals());

describe("display mode", () => {
  it("defaults to bot and persists debug", () => {
    const data = stubStorage();
    expect(readDisplayMode()).toBe("bot");
    writeDisplayMode("debug");
    expect(data.get(DISPLAY_MODE_KEY)).toBe("debug");
    expect(readDisplayMode()).toBe("debug");
  });

  it("falls back to bot for junk or missing storage", () => {
    stubStorage().set(DISPLAY_MODE_KEY, "verbose");
    expect(readDisplayMode()).toBe("bot");
    vi.unstubAllGlobals();
    vi.stubGlobal("localStorage", undefined);
    expect(readDisplayMode()).toBe("bot");
  });
});
