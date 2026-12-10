import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isChunkLoadFailure,
  reloadOnceForMissingChunk,
  shouldReloadForMissingChunk,
} from "./chunkReload.js";

const stored = new Map<string, string>();
const reload = vi.fn();

function stubBrowser(): void {
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  vi.stubGlobal("window", { location: { reload } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  stored.clear();
  reload.mockClear();
});

describe("isChunkLoadFailure", () => {
  it("recognises a chunk a deploy pruned, in every browser's wording", () => {
    for (const message of [
      "Failed to fetch dynamically imported module: https://x/assets/SettingsLayout-a.js",
      "Importing a module script failed.",
      "error loading dynamically imported module",
      "ChunkLoadError: Loading chunk 12 failed.",
    ]) {
      expect(isChunkLoadFailure(new TypeError(message))).toBe(true);
      expect(isChunkLoadFailure(message)).toBe(true);
    }
  });

  it("leaves real errors to the error boundary", () => {
    expect(isChunkLoadFailure(new Error("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkLoadFailure(undefined)).toBe(false);
  });
});

describe("reloadOnceForMissingChunk", () => {
  it("reloads the first time", () => {
    stubBrowser();
    expect(reloadOnceForMissingChunk(1_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not loop when the new build fails the same way", () => {
    stubBrowser();
    expect(shouldReloadForMissingChunk(2_000, 1_000)).toBe(false);
    reloadOnceForMissingChunk(1_000);
    expect(reloadOnceForMissingChunk(2_000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again for a later deploy", () => {
    stubBrowser();
    reloadOnceForMissingChunk(1_000);
    expect(reloadOnceForMissingChunk(11_001)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
