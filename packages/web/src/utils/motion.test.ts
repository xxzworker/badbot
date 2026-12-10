import { describe, expect, it } from "vitest";
import { bezierAt, CURVE_X, CURVE_Y, EASING_X } from "./motion.js";

describe("bezierAt", () => {
  it("starts at 0 and ends at 1", () => {
    expect(bezierAt(CURVE_Y, 0)).toBe(0);
    expect(bezierAt(CURVE_Y, 1)).toBe(1);
  });

  it("goes across faster than up", () => {
    expect(bezierAt(CURVE_X, 0.3)).toBeGreaterThan(bezierAt(CURVE_Y, 0.3));
  });

  it("matches a linear curve exactly", () => {
    expect(bezierAt([0, 0, 1, 1], 0.4)).toBeCloseTo(0.4, 4);
  });

  it("only grows", () => {
    let last = 0;
    for (let t = 0.05; t <= 1; t += 0.05) {
      const value = bezierAt(CURVE_Y, t);
      expect(value).toBeGreaterThanOrEqual(last);
      last = value;
    }
  });
});

describe("EASING_X", () => {
  it("is a CSS cubic-bezier", () => {
    expect(EASING_X).toBe("cubic-bezier(0.23, 1, 0.32, 1)");
  });
});
