import { describe, expect, it } from "vitest";
import { readAppHeightPx } from "./appHeight.js";

describe("readAppHeightPx", () => {
  it("uses the visual viewport when it is a real height", () => {
    expect(readAppHeightPx(712.4, 844)).toBe(712);
  });

  it("falls back to innerHeight when the visual viewport is 0 or missing", () => {
    expect(readAppHeightPx(0, 844)).toBe(844);
    expect(readAppHeightPx(undefined, 844)).toBe(844);
  });

  it("ignores a frame that would collapse the layout", () => {
    expect(readAppHeightPx(0, 0)).toBeNull();
    expect(readAppHeightPx(12, 0)).toBeNull();
    expect(readAppHeightPx(Number.NaN, Number.NaN)).toBeNull();
  });
});
