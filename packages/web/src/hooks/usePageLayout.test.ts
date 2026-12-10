// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { isPageLayout, pageLayoutQuery } from "./usePageLayout.js";
import { UI_STYLE_KEY } from "../utils/uiStyle.js";

describe("page layout breakpoint", () => {
  afterEach(() => {
    localStorage.removeItem(UI_STYLE_KEY);
    vi.restoreAllMocks();
  });

  it("flips modern at 925px and classic at 768px", () => {
    expect(pageLayoutQuery("modern")).toBe("(max-width: 925px)");
    expect(pageLayoutQuery("classic")).toBe("(max-width: 768px)");
  });

  it("asks the browser with the query of the stored style", () => {
    const asked: string[] = [];
    vi.stubGlobal("matchMedia", (query: string) => {
      asked.push(query);
      return { matches: true } as MediaQueryList;
    });
    expect(isPageLayout()).toBe(true);
    localStorage.setItem(UI_STYLE_KEY, "classic");
    isPageLayout();
    expect(asked).toEqual(["(max-width: 925px)", "(max-width: 768px)"]);
    vi.unstubAllGlobals();
  });
});
