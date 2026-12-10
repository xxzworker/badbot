import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTheme, resolveTheme, THEME_KEY } from "./theme.js";

const attributes: Record<string, string> = {};
const stored = new Map<string, string>();
const meta = { content: "#ffffff" };

function stubBrowser(): void {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: (name: string, value: string) => {
        attributes[name] = value;
      },
    },
    querySelector: (selector: string) => (selector === 'meta[name="theme-color"]' ? meta : null),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  stored.clear();
  meta.content = "#ffffff";
  for (const key of Object.keys(attributes)) delete attributes[key];
});

describe("resolveTheme", () => {
  it("resolves light preference directly", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("light", false)).toBe("light");
  });

  it("resolves dark preference directly", () => {
    expect(resolveTheme("dark", true)).toBe("dark");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("resolves system preference based on systemPrefersDark", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });
});

describe("applyTheme", () => {
  it("remembers an explicit choice for the next first paint", () => {
    stubBrowser();
    expect(applyTheme("light")).toBe("light");
    expect(attributes["data-theme"]).toBe("light");
    expect(stored.get(THEME_KEY)).toBe("light");
  });

  it("forgets the choice when the owner follows the system again", () => {
    stubBrowser();
    stored.set(THEME_KEY, "dark");
    applyTheme("system");
    expect(stored.has(THEME_KEY)).toBe(false);
  });

  // A white address bar over the dark page is the symptom (tweb-mobile P1-02).
  it("keeps the browser chrome colour in step with the theme", () => {
    stubBrowser();
    applyTheme("dark");
    expect(meta.content).toBe("#0f151b");
    applyTheme("light");
    expect(meta.content).toBe("#ffffff");
  });

  it("survives a document without the theme-color meta", () => {
    stubBrowser();
    vi.stubGlobal("document", {
      documentElement: { setAttribute: () => undefined },
      querySelector: () => null,
    });
    expect(() => applyTheme("dark")).not.toThrow();
  });
});

describe("first paint", () => {
  it("applies the remembered choice in index.html before the app is fetched", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(html).toContain(`localStorage.getItem("${THEME_KEY}")`);
    // The bootstrap has to run in <head>, ahead of the module that mounts React.
    expect(html.indexOf(THEME_KEY)).toBeLessThan(html.indexOf("/src/main.tsx"));
  });

  it("lets the layout reach under the notch so the safe-area insets are non-zero", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(html).toContain("viewport-fit=cover");
  });

  it("repaints the chrome colour from the same script, before the app is fetched", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(html).toContain('meta[name="theme-color"]');
    expect(html).toContain("#0f151b");
    expect(html.indexOf("#0f151b")).toBeLessThan(html.indexOf("/src/main.tsx"));
  });
});
