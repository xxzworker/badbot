import { useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

/** A finger has to rest this long before a bubble counts as long-pressed. */
export const LONG_PRESS_MS = 450;
/** Past this much travel the gesture is a scroll or a swipe, not a press. */
export const LONG_PRESS_MOVE_TOLERANCE = 8;

export interface LongPressOptions {
  onLongPress: (target: EventTarget | null) => void;
  delay?: number;
  moveTolerance?: number;
}

export interface LongPressHandlers {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * Pressing one of these belongs to the browser (or to the control), not to the press menu. A bubble
 * whose text is being selected (.is-selecting) is the browser's too: the press adjusts the selection.
 * A link is not among them: bubbles turn the system's link menu off, so the press menu's 复制链接 copies it.
 */
const NATIVE_TARGETS = "button, input, textarea, select, video, audio, [contenteditable='true'], .is-selecting";

/**
 * Touch-only long press. Mouse users keep the right-click menu, so a pointerType check keeps this
 * from firing twice on a desktop, and a `(hover: none)` style block is not needed to gate the logic.
 */
export function useLongPress({
  onLongPress,
  delay = LONG_PRESS_MS,
  moveTolerance = LONG_PRESS_MOVE_TOLERANCE,
}: LongPressOptions): LongPressHandlers {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const firedRef = useRef(false);
  const suppressRef = useRef<{ el: HTMLElement; handler: (event: MouseEvent) => void } | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearSuppress = useCallback(() => {
    const pending = suppressRef.current;
    if (!pending) return;
    pending.el.removeEventListener("click", pending.handler, true);
    suppressRef.current = null;
  }, []);

  useEffect(() => () => {
    clearTimer();
    clearSuppress();
  }, [clearTimer, clearSuppress]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      clearTimer();
      // A stale guard from the previous gesture would eat this one's click.
      clearSuppress();
      const isTouch = event.pointerType === "touch" || event.pointerType === "pen";
      if (!isTouch || !event.isPrimary) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(NATIVE_TARGETS)) return;
      const el = event.currentTarget;
      startRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
      firedRef.current = false;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const start = startRef.current;
        if (!start) return;
        firedRef.current = true;
        // The browser may have started selecting text under the finger; our menu replaces that.
        window.getSelection()?.removeAllRanges();
        // The finger coming up still produces a click: swallow that one, so a long press cannot
        // also hit the retry button or toggle the menu shut again.
        const handler = (click: MouseEvent) => {
          click.preventDefault();
          click.stopPropagation();
          clearSuppress();
        };
        suppressRef.current = { el, handler };
        el.addEventListener("click", handler, true);
        onLongPress(target);
      }, delay);
    },
    [clearSuppress, clearTimer, delay, onLongPress]
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const start = startRef.current;
      if (!start || start.pointerId !== event.pointerId) return;
      if (Math.abs(event.clientX - start.x) <= moveTolerance && Math.abs(event.clientY - start.y) <= moveTolerance) {
        return;
      }
      // Moved: the page scrolls or the user swipes instead.
      startRef.current = null;
      clearTimer();
    },
    [clearTimer, moveTolerance]
  );

  const endGesture = useCallback(() => {
    startRef.current = null;
    clearTimer();
  }, [clearTimer]);

  const onPointerUp = useCallback(() => {
    endGesture();
  }, [endGesture]);

  const onPointerCancel = useCallback(() => {
    endGesture();
  }, [endGesture]);

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel };
}
