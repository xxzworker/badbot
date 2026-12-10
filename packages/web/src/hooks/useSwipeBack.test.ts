import { describe, expect, it } from "vitest";
import {
  SWIPE_BACK_EDGE_PX,
  SWIPE_BACK_TRIGGER_PX,
  isEdgeSwipeStart,
  isHorizontalSwipe,
  isSwipeBackRelease,
  isVerticalSwipe,
} from "./useSwipeBack.js";

describe("swipe back gesture", () => {
  it("only starts inside the left edge zone", () => {
    expect(isEdgeSwipeStart(0)).toBe(true);
    expect(isEdgeSwipeStart(SWIPE_BACK_EDGE_PX)).toBe(true);
    expect(isEdgeSwipeStart(SWIPE_BACK_EDGE_PX + 1)).toBe(false);
    expect(isEdgeSwipeStart(200)).toBe(false);
  });

  it("triggers only past 80px with horizontal dominance", () => {
    expect(isSwipeBackRelease(2, 400, 2 + SWIPE_BACK_TRIGGER_PX, 404)).toBe(false);
    expect(isSwipeBackRelease(2, 400, 2 + SWIPE_BACK_TRIGGER_PX + 1, 404)).toBe(true);
    // Diagonal: sideways enough but the vertical travel wins, so it is a scroll, not a back.
    expect(isSwipeBackRelease(2, 400, 120, 560)).toBe(false);
    expect(isSwipeBackRelease(2, 400, 120, 300)).toBe(true);
  });

  it("claims an axis only after the finger left the slop zone", () => {
    expect(isHorizontalSwipe(8, 1)).toBe(false);
    expect(isHorizontalSwipe(30, 4)).toBe(true);
    expect(isVerticalSwipe(4, 30)).toBe(true);
    expect(isVerticalSwipe(30, 4)).toBe(false);
  });
});
