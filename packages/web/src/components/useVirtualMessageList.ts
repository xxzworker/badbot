import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EARLIER_SETTLE_MS } from "./useLoadEarlier";

export interface VirtualMessageListOptions<T> {
  items: T[];
  getItemKey: (item: T) => string;
  containerRef: React.RefObject<HTMLElement | null>;
  /** Only virtualize when items count exceeds threshold. Defaults to 300. */
  threshold?: number;
  /** Estimated height in pixels for unmeasured items. Defaults to 80. */
  estimatedItemHeight?: number;
  /** Number of extra pixels to render above and below viewport. Defaults to 500. */
  overscanPx?: number;
  /** The flex gap between rendered rows; spacers must carry the gap of the rows they replace. */
  gapPx?: number;
}

export interface VirtualMessageListResult<T> {
  virtualItems: T[];
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  isVirtual: boolean;
  measureRef: (key: string) => (el: HTMLElement | null) => void;
}

// Below this many rows every row is simply rendered and the browser scrolls natively. Spacers hold
// estimated heights, so each virtual window shift re-measures and re-anchors under the reader's
// finger — that was the up-and-down jumping. History arrives in pages, so a chat rarely gets here.
const DEFAULT_THRESHOLD = 300;
const DEFAULT_ESTIMATED_HEIGHT = 80;
// Rows above and below the viewport that stay mounted. A phone flick crosses more than one screen
// per frame, so a thin margin meant rendering a fresh row mid-gesture on every step.
const DEFAULT_OVERSCAN_PX = 800;

/** Binary search for the first index where offsets[i] + itemHeight >= target */
// At the bottom, useStickToBottom owns scrollTop; compensating here too made the tail jump twice.
const nearBottom = (c: HTMLElement): boolean => c.scrollHeight - c.scrollTop - c.clientHeight <= 48;

export function findStartIndex(offsets: number[], heights: number[], target: number): number {
  let low = 0;
  let high = offsets.length - 1;
  // Scrolling past the modelled height (spacers still settling) must not collapse the window
  // to the first item: keep the last one instead.
  let result = Math.max(0, offsets.length - 1);

  while (low <= high) {
    const mid = (low + high) >> 1;
    const bottom = offsets[mid]! + heights[mid]!;
    if (bottom >= target) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

/** Binary search for the first index where offsets[i] >= target */
export function findEndIndex(offsets: number[], target: number): number {
  let low = 0;
  let high = offsets.length - 1;
  let result = offsets.length;

  while (low <= high) {
    const mid = (low + high) >> 1;
    if (offsets[mid]! >= target) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function useVirtualMessageList<T>({
  items,
  getItemKey,
  containerRef,
  threshold = DEFAULT_THRESHOLD,
  estimatedItemHeight = DEFAULT_ESTIMATED_HEIGHT,
  overscanPx = DEFAULT_OVERSCAN_PX,
  gapPx = 0,
}: VirtualMessageListOptions<T>): VirtualMessageListResult<T> {
  const isVirtual = items.length > threshold;

  const heightsRef = useRef<Map<string, number>>(new Map());
  const elementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const measureCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const [heightVersion, setHeightVersion] = useState(0);

  // Compute item heights & cumulative offsets. heightVersion must be a dep: measurements
  // live in a ref, and without it the spacers stay on the 80px estimate forever.
  const { offsets, itemHeights, totalHeight } = useMemo(() => {
    const count = items.length;
    const offsetsArr = new Array<number>(count);
    const heightsArr = new Array<number>(count);
    let cumulative = 0;

    for (let i = 0; i < count; i++) {
      offsetsArr[i] = cumulative;
      const key = getItemKey(items[i]!);
      const h = heightsRef.current.get(key) ?? estimatedItemHeight;
      heightsArr[i] = h;
      // Each item owns the flex gap that follows it, so an offset is where that item starts,
      // nothing skipped in between. The last item has no trailing gap.
      cumulative += h + (i === count - 1 ? 0 : gapPx);
    }

    return {
      offsets: offsetsArr,
      itemHeights: heightsArr,
      totalHeight: cumulative,
    };
  }, [items, getItemKey, estimatedItemHeight, gapPx, heightVersion]);

  // Viewport scroll state
  const [range, setRange] = useState<{ start: number; end: number }>(() => {
    if (!isVirtual) {
      return { start: 0, end: items.length };
    }
    // Initially assume bottom view when conversation is long
    const initialCount = 15;
    const start = Math.max(0, items.length - initialCount);
    return { start, end: items.length };
  });

  const updateRange = useCallback(() => {
    const container = containerRef.current;
    if (!container || !isVirtual || items.length === 0) {
      setRange({ start: 0, end: items.length });
      return;
    }

    const scrollTop = container.scrollTop;
    const clientHeight = container.clientHeight;

    const visibleTop = Math.max(0, scrollTop - overscanPx);
    const visibleBottom = scrollTop + clientHeight + overscanPx;

    const start = findStartIndex(offsets, itemHeights, visibleTop);
    const end = Math.min(items.length, findEndIndex(offsets, visibleBottom) + 1);

    setRange((prev) => {
      if (prev.start === start && prev.end === end) return prev;
      return { start, end };
    });
  }, [containerRef, isVirtual, items.length, offsets, itemHeights, overscanPx]);

  // Listen to container scroll events
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !isVirtual) return;

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateRange();
      });
    };

    container.addEventListener("scroll", onScroll, { passive: true });
    updateRange();

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, isVirtual, updateRange]);

  // Synchronize range immediately on layout when items/offsets change
  const virtualBefore = useRef(isVirtual);
  useIsomorphicLayoutEffect(() => {
    virtualBefore.current = isVirtual;
    if (isVirtual) {
      updateRange();
    }
  }, [isVirtual, updateRange]);

  // Measure freshly mounted rows before the browser paints. The ResizeObserver below only reports
  // after paint, so a row's real height replaced the estimate one frame late: the reader saw the
  // list jump by the estimate error and snap back. Reading offset here keeps it to one paint.
  const prevRangeRef = useRef({ start: -1, end: -1 });
  useIsomorphicLayoutEffect(() => {
    if (!isVirtual) return;
    const prevRange = prevRangeRef.current;
    prevRangeRef.current = { start: range.start, end: range.end };
    if (prevRange.start === range.start && prevRange.end === range.end) return;
    let changed = false;
    for (const [key, el] of elementsRef.current) {
      const height = el.offsetHeight;
      if (height > 0 && heightsRef.current.get(key) !== height) {
        heightsRef.current.set(key, height);
        changed = true;
      }
    }
    if (changed) setHeightVersion((v) => v + 1);
  }, [isVirtual, range.start, range.end]);

  // Keep the row under the viewport still when measured heights above it change.
  // Skip when the list length changes: prepended history is held by useLoadEarlier.
  // A correction must never fight the reader's own wheel or drag: while they are moving the
  // list, height changes are theirs to see, not ours to compensate.
  const userScrollAt = useRef(Number.NEGATIVE_INFINITY);
  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const mark = () => {
      userScrollAt.current = performance.now();
    };
    // Momentum keeps firing scroll events after the finger lifts. Writing scrollTop during that
    // coast stops it dead, so the window stays open for as long as the coast lasts.
    const onScroll = () => {
      // Any scroll — finger or coast — means the reader is moving the list. Correcting under them
      // is what stops a flick dead, so the window stays open until the list actually settles.
      userScrollAt.current = performance.now();
    };
    container.addEventListener("wheel", mark, { passive: true });
    container.addEventListener("touchmove", mark, { passive: true });
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("wheel", mark);
      container.removeEventListener("touchmove", mark);
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerRef]);

  const prevOffsetsRef = useRef<number[]>([]);
  const prevLengthRef = useRef(items.length);
  /** When the list length last changed; anchoring below cedes to useLoadEarlier for a while. */
  const lengthChangedAt = useRef(Number.NEGATIVE_INFINITY);
  useIsomorphicLayoutEffect(() => {
    const prevOffsets = prevOffsetsRef.current;
    const lengthChanged = prevLengthRef.current !== items.length;
    prevOffsetsRef.current = offsets;
    prevLengthRef.current = items.length;
    if (lengthChanged) lengthChangedAt.current = performance.now();
    if (!isVirtual || lengthChanged) return;
    const container = containerRef.current;
    if (!container || prevOffsets.length === 0) return;
    const idx = Math.min(range.start, Math.max(0, items.length - 1));
    const prev = prevOffsets[idx];
    const next = offsets[idx];
    if (prev === undefined || next === undefined) return;
    const delta = next - prev;
    if (delta !== 0 && !nearBottom(container) && performance.now() - userScrollAt.current > 240) container.scrollTop += delta;
  }, [isVirtual, offsets, items.length, range.start, containerRef]);

  // Spacers hold estimates, so the moment a row renders at its real height the stream grows or
  // shrinks above the reader and the list drifts. Model offsets cannot see that (a row's own
  // height never moves its own offset), so anchor on the DOM. This runs only when a measurement
  // or the window changes — running it on every render was what made the stream vibrate.
  const anchorRef = useRef<{ key: string; absTop: number } | null>(null);
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (!isVirtual || container === null) return;
    const absTopOf = (el: HTMLElement): number =>
      el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const previous = anchorRef.current;
    // Skip anchor adjustment while useLoadEarlier handles prepended history; its hold owns scrollTop.
    const recentLengthChange = performance.now() - lengthChangedAt.current < EARLIER_SETTLE_MS;
    if (previous !== null && !nearBottom(container) && performance.now() - userScrollAt.current > 240 && !recentLengthChange) {
      const el = elementsRef.current.get(previous.key);
      if (el !== undefined) {
        const drift = Math.round((absTopOf(el) - previous.absTop) * 100) / 100;
        if (Math.abs(drift) >= 0.5) container.scrollTop += drift;
      }
    }
    const currentRange = rangeRef.current;
    const first = itemsRef.current[currentRange.start];
    const firstKey = first === undefined ? null : getItemKey(first);
    const firstEl = firstKey === null ? undefined : elementsRef.current.get(firstKey);
    anchorRef.current =
      firstKey === null || firstEl === undefined ? null : { key: firstKey, absTop: absTopOf(firstEl) };
    // Only a measurement can shift a row under the reader. Re-running this on every scroll frame
    // (range changes) made the list vibrate against itself.
  }, [isVirtual, heightVersion, containerRef]);


  // ResizeObserver for measuring visible items
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  useIsomorphicLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined" || !isVirtual) return;

    let rafId: number | null = null;
    let flushTimer: number | undefined;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.virtualKey;
        if (!key) continue;
        const height = Math.round(
          entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
        );
        if (height > 0 && heightsRef.current.get(key) !== height) {
          heightsRef.current.set(key, height);
          changed = true;
        }
      }
      if (changed) {
        // Re-measuring mid-gesture rebuilds every spacer under the reader's finger, which is
        // what made a flick stutter and stop. Hold the new heights until the list settles,
        // then apply them in one commit.
        if (performance.now() - userScrollAt.current < 420) {
          flushTimer = window.setTimeout(() => {
            flushTimer = undefined;
            setHeightVersion((v) => v + 1);
          }, 460);
          return;
        }
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          setHeightVersion((v) => v + 1);
        });
      }
    });

    resizeObserverRef.current = observer;
    for (const el of elementsRef.current.values()) {
      observer.observe(el);
    }

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (flushTimer !== undefined) window.clearTimeout(flushTimer);
      observer.disconnect();
      resizeObserverRef.current = null;
    };
  }, [isVirtual]);

  // Stable measure callback generator
  const measureRef = useCallback(
    (key: string) => {
      let cb = measureCallbacksRef.current.get(key);
      if (!cb) {
        cb = (el: HTMLElement | null) => {
          // Keep mounted rows registered before virtualization starts, so crossing the
          // threshold lets the observer measure existing rows as well as newly mounted ones.
          const prevEl = elementsRef.current.get(key);
          if (prevEl && prevEl !== el && resizeObserverRef.current) {
            resizeObserverRef.current.unobserve(prevEl);
          }
          if (!el) {
            elementsRef.current.delete(key);
            return;
          }
          el.dataset.virtualKey = key;
          elementsRef.current.set(key, el);
          // Measuring is the ResizeObserver's job only: writing the height here as well made its
          // first observation look unchanged, so no version bump followed and the spacers kept the
          // 80px estimate for a 143px row. That height error then fed the pin/rerender loop below.
          if (resizeObserverRef.current) {
            resizeObserverRef.current.observe(el);
          }
        };
        measureCallbacksRef.current.set(key, cb);
      }
      return cb;
    },
    []
  );

  if (!isVirtual) {
    return {
      virtualItems: items,
      startIndex: 0,
      endIndex: items.length,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      isVirtual: false,
      measureRef,
    };
  }

  // The window is only kept while virtual, so the commit that crosses the threshold (a page of
  // history landing) still held the window from mount: it unmounted the rows on screen, losing the
  // reader's place, and left the rows above unmeasured. That commit shows every row instead; the
  // layout pass measures them all and then picks the window.
  const shown = virtualBefore.current ? range : { start: 0, end: items.length };
  const startIndex = Math.min(shown.start, Math.max(0, items.length - 1));
  const endIndex = Math.min(items.length, Math.max(startIndex + 1, shown.end));

  // Offsets include the flex gap of every skipped row, so the spacers keep the stream exactly as
  // tall as it is with every row rendered: the content never shifts while the window moves.
  const topSpacerHeight = offsets[startIndex] ?? 0;
  const bottomSpacerHeight = Math.max(0, totalHeight - (offsets[endIndex] ?? totalHeight));
  const virtualItems = items.slice(startIndex, endIndex);

  return {
    virtualItems,
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
    isVirtual: true,
    measureRef,
  };
}
