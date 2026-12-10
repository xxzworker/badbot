import { afterEach, describe, expect, it, vi } from "vitest";
import { readUiStyle, writeUiStyle, UI_STYLE_KEY } from "./uiStyle.js";

function stubStorage(): Map<string, string> {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  });
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: vi.fn(),
      getAttribute: vi.fn(),
    },
  });
  return data;
}

afterEach(() => vi.unstubAllGlobals());

describe("uiStyle", () => {
  it("defaults to modern and persists classic", () => {
    const data = stubStorage();
    expect(readUiStyle()).toBe("modern");
    writeUiStyle("classic");
    expect(data.get(UI_STYLE_KEY)).toBe("classic");
    expect(readUiStyle()).toBe("classic");
  });

  it("can switch back to modern", () => {
    const data = stubStorage();
    writeUiStyle("classic");
    expect(readUiStyle()).toBe("classic");
    writeUiStyle("modern");
    expect(data.get(UI_STYLE_KEY)).toBe("modern");
    expect(readUiStyle()).toBe("modern");
  });

  it("falls back to modern for junk or missing storage", () => {
    stubStorage().set(UI_STYLE_KEY, "unknown-style");
    expect(readUiStyle()).toBe("modern");
    vi.unstubAllGlobals();
    vi.stubGlobal("localStorage", undefined);
    expect(readUiStyle()).toBe("modern");
  });
});
