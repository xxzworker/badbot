import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCENT_KEY,
  DEFAULT_ACCENT,
  applyAccent,
  readAccent,
} from "./accent.js";

function stubBrowser(): { data: Map<string, string>; attributes: Map<string, string> } {
  const data = new Map<string, string>();
  const attributes = new Map<string, string>();

  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  });

  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: (name: string, val: string) => void attributes.set(name, val),
      removeAttribute: (name: string) => void attributes.delete(name),
      getAttribute: (name: string) => attributes.get(name) ?? null,
    },
  });

  vi.stubGlobal("window", { dispatchEvent: vi.fn() });

  return { data, attributes };
}

afterEach(() => vi.unstubAllGlobals());

describe("theme accent utility", () => {
  it("defaults to blue and persists accent choice", () => {
    const { data, attributes } = stubBrowser();
    expect(readAccent()).toBe(DEFAULT_ACCENT);

    applyAccent("purple");
    expect(data.get(ACCENT_KEY)).toBe("purple");
    expect(attributes.get("data-accent")).toBe("purple");
    expect(readAccent()).toBe("purple");
  });

  it("removes attribute and storage key when setting default blue", () => {
    const { data, attributes } = stubBrowser();
    data.set(ACCENT_KEY, "orange");
    attributes.set("data-accent", "orange");

    applyAccent(DEFAULT_ACCENT);
    expect(data.has(ACCENT_KEY)).toBe(false);
    expect(attributes.has("data-accent")).toBe(false);
    expect(readAccent()).toBe(DEFAULT_ACCENT);
  });

  it("falls back to default blue for invalid or missing storage", () => {
    const { data } = stubBrowser();
    data.set(ACCENT_KEY, "unknown-color");
    expect(readAccent()).toBe(DEFAULT_ACCENT);

    vi.unstubAllGlobals();
    vi.stubGlobal("localStorage", undefined);
    expect(readAccent()).toBe(DEFAULT_ACCENT);
  });
});
