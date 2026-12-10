import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  findStartIndex,
  findEndIndex,
  useVirtualMessageList,
  type VirtualMessageListResult,
} from "./useVirtualMessageList.js";

interface TestItem {
  id: string;
  text: string;
}

function createItems(count: number): TestItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `item-${i}`,
    text: `Message ${i}`,
  }));
}

describe("findStartIndex & findEndIndex binary search algorithms", () => {
  const heights = [100, 100, 100, 100, 100]; // 5 items, each 100px
  const offsets = [0, 100, 200, 300, 400];

  it("finds the first item intersecting target top", () => {
    // target at 0: item 0 [0..100] intersects
    expect(findStartIndex(offsets, heights, 0)).toBe(0);
    // target at 150: item 1 [100..200] intersects
    expect(findStartIndex(offsets, heights, 150)).toBe(1);
    // target at 299: item 2 [200..300] intersects
    expect(findStartIndex(offsets, heights, 299)).toBe(2);
    // target at 301: item 3 [300..400] intersects
    expect(findStartIndex(offsets, heights, 301)).toBe(3);
  });

  it("finds the end item intersecting target bottom", () => {
    // target at 150: item 1 [100] is < 150, item 2 [200] is >= 150
    expect(findEndIndex(offsets, 150)).toBe(2);
    // target at 450: beyond offset of item 4 (400)
    expect(findEndIndex(offsets, 450)).toBe(5);
  });
});

describe("useVirtualMessageList in component render", () => {
  it("does not virtualize when item count is below threshold", () => {
    const items = createItems(15);
    let captured: VirtualMessageListResult<TestItem> | null = null;
    const containerRef = { current: null };

    const Component: React.FC = () => {
      captured = useVirtualMessageList({
        items,
        getItemKey: (it) => it.id,
        containerRef,
        threshold: 40,
      });
      return <div>rendered</div>;
    };

    renderToStaticMarkup(<Component />);

    expect(captured).not.toBeNull();
    expect(captured!.isVirtual).toBe(false);
    expect(captured!.virtualItems).toHaveLength(15);
    expect(captured!.startIndex).toBe(0);
    expect(captured!.endIndex).toBe(15);
    expect(captured!.topSpacerHeight).toBe(0);
    expect(captured!.bottomSpacerHeight).toBe(0);
  });

  it("activates virtualization when item count exceeds threshold", () => {
    const items = createItems(100);
    let captured: VirtualMessageListResult<TestItem> | null = null;
    const containerRef = { current: null };

    const Component: React.FC = () => {
      captured = useVirtualMessageList({
        items,
        getItemKey: (it) => it.id,
        containerRef,
        threshold: 40,
        estimatedItemHeight: 100,
      });
      return <div>rendered</div>;
    };

    renderToStaticMarkup(<Component />);

    expect(captured).not.toBeNull();
    expect(captured!.isVirtual).toBe(true);
    // By default, initializes at tail of conversation
    expect(captured!.endIndex).toBe(100);
    expect(captured!.startIndex).toBeGreaterThanOrEqual(80);
    expect(captured!.topSpacerHeight).toBeGreaterThan(0);
  });

  it("returns stable measureRef callback", () => {
    const items = createItems(10);
    let captured: VirtualMessageListResult<TestItem> | null = null;
    const containerRef = { current: null };

    const Component: React.FC = () => {
      captured = useVirtualMessageList({
        items,
        getItemKey: (it) => it.id,
        containerRef,
      });
      return <div>rendered</div>;
    };

    renderToStaticMarkup(<Component />);
    expect(captured).not.toBeNull();

    const cb1 = captured!.measureRef("item-1");
    const cb2 = captured!.measureRef("item-1");
    expect(cb1).toBe(cb2);
  });
});
