import { describe, expect, it } from "vitest";
import { scrollDeltaToReveal } from "./SettingsLayout.js";

describe("scrollDeltaToReveal", () => {
  const keyboardUp = { top: 0, height: 430 };

  it("leaves a field alone while it is fully visible", () => {
    expect(scrollDeltaToReveal({ top: 100, height: 40 }, keyboardUp)).toBe(0);
    expect(scrollDeltaToReveal({ top: 0, height: 430 }, keyboardUp)).toBe(0);
  });

  it("centres a field the keyboard covers", () => {
    // The case from the audit: a textarea at y 412..558 under a 430px-tall viewport.
    expect(scrollDeltaToReveal({ top: 412, height: 146 }, keyboardUp)).toBe(270);
  });

  it("centres a field above the visible area too", () => {
    expect(scrollDeltaToReveal({ top: -60, height: 40 }, keyboardUp)).toBe(-255);
  });
});
