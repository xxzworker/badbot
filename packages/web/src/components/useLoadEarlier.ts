import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** Within this many pixels of the top, the list asks for the next older page. */
export const EARLIER_TRIGGER_PX = 120;
/** How long the view stays pinned to the reader's place after history arrives. */
export const EARLIER_SETTLE_MS = 600;
/** How long the list must sit still before the view may be re-held. */
const QUIET_MS = 320;

interface LoadEarlierOptions {
  /** The open conversation: a place kept for another one's older page does not apply to it. */
  resetKey: string;
  containerRef: RefObject<HTMLElement | null>;
  /** an older page exists and none is on its way */
  canLoad: boolean;
  /** an older page is on its way */
  loading: boolean;
  count: number;
  onLoadEarlier: () => void;
}

interface Place {
  /** the row at the top of the viewport when the page was asked for, and where it stands in the
   * list's content: scrolling leaves that alone, only rows landing or growing above it move it */
  anchor: HTMLElement | null;
  anchorTop: number;
  /** fallback: distance from the bottom, which older rows above leave alone */
  distance: number;
}

interface Hold extends Place {
  until: number;
}

/** Where a row stands in the list's content, whatever the list is scrolled to. */
function contentTop(el: HTMLElement, row: HTMLElement): number {
  return row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

/** The first message row that starts inside the top of the viewport, and where it stands. */
function place(el: HTMLElement): Place {
  const box = el.getBoundingClientRect();
  const row = [...el.querySelectorAll<HTMLElement>(".message-row")].find((r) => {
    const top = r.getBoundingClientRect().top;
    return top >= box.top - 1 && top < box.top + 300;
  }) ?? null;
  return { anchor: row, anchorTop: row === null ? 0 : contentTop(el, row), distance: el.scrollHeight - el.clientHeight - el.scrollTop };
}

/**
 * Pages in older history as the reader reaches the top, and keeps their place while the rows
 * land above. Returns a check to call on scroll; the effect also covers a list too short to scroll.
 */
export function useLoadEarlier({ resetKey, containerRef, canLoad, loading, count, onLoadEarlier }: LoadEarlierOptions) {
  const hold = useRef<Hold | null>(null);
  /** The reader's place when a page was asked for, and the row count then; null once it landed. */
  const asked = useRef<(Place & { count: number }) | null>(null);
  /** When the list last scrolled at all — finger, coast or our own pin. */
  const lastScrollAt = useRef(Number.NEGATIVE_INFINITY);
  const pendingTimer = useRef<number | null>(null);
  const holdViewRef = useRef<() => void>(() => {});

  // Put the held row back where it was. Rows above get measured as they render, so this runs
  // again on every resize of the list while the settle window is open.
  const holdView = useCallback((landing = false) => {
    const el = containerRef.current;
    const state = hold.current;
    if (!el || !state) return;
    // The page landing itself is corrected in the frame it renders, scroll or not: a page is
    // asked for by scrolling, so it nearly always lands inside the quiet window. Waiting showed
    // the older page for a third of a second, and a wheel or touch meanwhile dropped the hold, so
    // the reader lost their place and, left at the top, pulled in every older page in a row.
    // Only the small settle corrections after it wait for the list to go quiet: writing scrollTop
    // during a coast stops it dead.
    if (!landing && performance.now() - lastScrollAt.current < QUIET_MS) {
      if (pendingTimer.current === null) {
        pendingTimer.current = window.setTimeout(() => {
          pendingTimer.current = null;
          holdViewRef.current();
        }, QUIET_MS + 20);
      }
      return;
    }
    if (state.anchor?.isConnected) {
      const now = contentTop(el, state.anchor);
      const drift = now - state.anchorTop;
      if (Math.abs(drift) >= 1) {
        el.scrollTop += drift;
        state.anchorTop = now;
      }
    } else {
      el.scrollTop = el.scrollHeight - el.clientHeight - state.distance;
    }
    // Rows above are measured over the next few hundred ms; keep the hold open until then,
    // but drop it once the settle window has passed so a stale hold cannot fight the reader.
    if (Date.now() > state.until) hold.current = null;
  }, [containerRef]);
  holdViewRef.current = holdView;

  // Another conversation opened: the last one's place (its page still on its way, or just landed)
  // put the new chat that far from its bottom, which read as the reader scrolling away from it.
  // Declared before the landing effect so the switch's commit never applies the old place.
  useLayoutEffect(() => {
    hold.current = null;
    asked.current = null;
    if (pendingTimer.current !== null) {
      window.clearTimeout(pendingTimer.current);
      pendingTimer.current = null;
    }
  }, [resetKey]);

  // The page lands in the commit that changes the count. That commit may be the first to show the
  // load at all: an answer back before React rendered the request folds into the same render, so
  // the place is taken when the page is asked for, not when "loading" shows.
  useLayoutEffect(() => {
    const el = containerRef.current;
    const start = asked.current;
    if (!el || start === null || (loading && count === start.count)) return;
    const landed: Hold = { anchor: start.anchor, anchorTop: start.anchorTop, distance: start.distance, until: Date.now() + EARLIER_SETTLE_MS };
    hold.current = landed;
    holdView(true);
    // A reply can arrive while the page is still on its way: keep waiting for the page.
    asked.current = loading ? { ...landed, count } : null;
  }, [loading, count, containerRef, holdView]);

  // The reader's own input ends the hold at once: their scroll wins.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const release = () => {
      hold.current = null;
    };
    const markScroll = () => {
      lastScrollAt.current = performance.now();
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const name of events) el.addEventListener(name, release, { passive: true });
    el.addEventListener("scroll", markScroll, { passive: true });
    return () => {
      for (const name of events) el.removeEventListener(name, release);
      el.removeEventListener("scroll", markScroll);
      if (pendingTimer.current !== null) {
        window.clearTimeout(pendingTimer.current);
        pendingTimer.current = null;
      }
    };
  }, [containerRef, count]);

  // The list mounts only once there are messages, so this re-attaches when the count changes.
  useEffect(() => {
    const stream = containerRef.current?.firstElementChild;
    if (!stream || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => holdView());
    observer.observe(stream);
    return () => observer.disconnect();
  }, [containerRef, holdView, count]);

  const checkTop = useCallback(() => {
    const el = containerRef.current;
    if (!el || !canLoad || el.scrollTop > EARLIER_TRIGGER_PX) return;
    asked.current = { ...place(el), count };
    hold.current = null;
    onLoadEarlier();
  }, [containerRef, canLoad, onLoadEarlier, count]);

  useEffect(() => {
    checkTop();
  }, [checkTop, count]);

  return checkTop;
}
