import { useEffect, useRef } from "react";

/**
 * In-app back swipe for the phone layout: a finger that starts at the left edge and travels more
 * than 80px to the right returns to the list. It lives beside the chat pages instead of replacing
 * the browser's own gesture, which iOS Safari and Android's edge swipe already handle.
 *
 * The listeners are passive and never preventDefault, so the page keeps scrolling vertically and a
 * wide bubble, code block or horizontally scrolling row keeps its own swipe. No transition is
 * applied either: with `prefers-reduced-motion: reduce` there is nothing to suppress.
 */
export const SWIPE_BACK_EDGE_PX = 24;
export const SWIPE_BACK_TRIGGER_PX = 80;
/** A finger that moves less than this cannot yet be claimed by either axis. */
const AXIS_SLOP_PX = 12;

/** True while the finger is close enough to the left edge to be a back gesture. */
export function isEdgeSwipeStart(clientX: number): boolean {
  return clientX >= 0 && clientX <= SWIPE_BACK_EDGE_PX;
}

/** The finger has moved right past the trigger distance and further sideways than up or down. */
export function isSwipeBackRelease(startX: number, startY: number, endX: number, endY: number): boolean {
  const dx = endX - startX;
  const dy = endY - startY;
  return dx > SWIPE_BACK_TRIGGER_PX && dx > Math.abs(dy);
}

/** Movement that clearly belongs to the horizontal axis. */
export function isHorizontalSwipe(dx: number, dy: number): boolean {
  return dx > AXIS_SLOP_PX && dx > Math.abs(dy);
}

/** Vertical movement that must cancel the gesture before it can swallow a scroll. */
export function isVerticalSwipe(dx: number, dy: number): boolean {
  return dy > AXIS_SLOP_PX && dy > Math.abs(dx);
}

function closestElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

/**
 * True when the touch belongs to something that owns horizontal swipes or is a layer of its own:
 * a scroller, a dialog, the full-page details pane, the lightbox, a context menu.
 */
export function isSwipeBackOrigin(target: EventTarget | null): boolean {
  let element = closestElement(target);
  for (let depth = 0; element !== null && depth < 8; depth++, element = element.parentElement) {
    if (element.hasAttribute("data-no-swipe-back")) return false;
    if (
      element.matches(
        '[role="dialog"], .lightbox-overlay, .bubble-context-menu, .search-palette-backdrop, .chat-details-pane',
      )
    ) {
      return false;
    }
    const style = getComputedStyle(element);
    const scrollsSideways =
      (style.overflowX === "auto" || style.overflowX === "scroll") &&
      element.scrollWidth > element.clientWidth + 4;
    if (scrollsSideways) return false;
  }
  return true;
}

/** Calls `onBack` when a left-edge swipe on a phone chat page crosses the trigger distance. */
export function useSwipeBack(enabled: boolean, onBack: () => void): void {
  const onBackRef = useRef(onBack);

  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let startX = 0;
    let startY = 0;
    let tracking = false;
    let horizontal = false;

    const reset = (): void => {
      tracking = false;
      horizontal = false;
    };

    const handleStart = (event: TouchEvent): void => {
      reset();
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (touch === undefined) return;
      if (!isEdgeSwipeStart(touch.clientX)) return;
      if (!isSwipeBackOrigin(event.target)) return;
      startX = touch.clientX;
      startY = touch.clientY;
      tracking = true;
    };

    const handleMove = (event: TouchEvent): void => {
      if (!tracking) return;
      const touch = event.touches[0];
      if (touch === undefined) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (isVerticalSwipe(dx, dy)) {
        reset();
        return;
      }
      if (isHorizontalSwipe(dx, dy)) horizontal = true;
    };

    const handleEnd = (event: TouchEvent): void => {
      if (!tracking) return;
      const touch = event.changedTouches[0];
      const shouldGoBack =
        horizontal &&
        touch !== undefined &&
        isSwipeBackRelease(startX, startY, touch.clientX, touch.clientY);
      reset();
      if (shouldGoBack) onBackRef.current();
    };

    window.addEventListener("touchstart", handleStart, { passive: true });
    window.addEventListener("touchmove", handleMove, { passive: true });
    window.addEventListener("touchend", handleEnd, { passive: true });
    window.addEventListener("touchcancel", reset, { passive: true });
    return () => {
      window.removeEventListener("touchstart", handleStart);
      window.removeEventListener("touchmove", handleMove);
      window.removeEventListener("touchend", handleEnd);
      window.removeEventListener("touchcancel", reset);
    };
  }, [enabled]);
}
