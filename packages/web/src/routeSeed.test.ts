// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeUiStyle } from "./utils/uiStyle.js";

vi.mock("./api/index.js", () => ({ api: {}, ApiRequestError: class extends Error {} }));

import { routeSeed } from "./App.js";

function at(path: string, narrow: boolean): void {
  window.history.replaceState(null, "", path);
  window.matchMedia = ((query: string) => ({
    matches: narrow,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

describe("routeSeed", () => {
  it.each(["/chat/%", "/rooms/%E0%A4"])("ignores malformed escaped ids at %s", (path) => {
    at(path, false);
    expect(routeSeed()).toEqual({});
  });

  it("puts the list page under settings or home loaded directly on a phone", () => {
    writeUiStyle("modern");
    at("/settings/models", true);
    expect(routeSeed()).toEqual({ sidebarOpen: true });
    at("/", true);
    expect(routeSeed()).toEqual({ sidebarOpen: true });
  });

  it("leaves the wide layout and conversations alone", () => {
    writeUiStyle("modern");
    at("/settings/models", false);
    expect(routeSeed()).toEqual({});
    at("/", false);
    expect(routeSeed()).toEqual({});
    at("/chat/main", true);
    expect(routeSeed()).toEqual({ activeBotId: "main" });
  });
});
