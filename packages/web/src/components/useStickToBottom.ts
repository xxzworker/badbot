import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { canMove, currentShiftY, EASING_Y, MOVE_MS, bezierAt, CURVE_Y } from "../utils/motion.js";

/** How close to the bottom still counts as "following" the conversation. */
const STICK_THRESHOLD = 48;
/** Longest a smooth glide to the bottom may hold back instant pinning. */
const GLIDE_MS = 800;
/** More rows than this arriving in one commit is a catch-up (history reloaded after a reconnect), not a live message. */
const SLIDE_MAX_ROWS = 2;

function sameRows(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Keep a message list pinned to the bottom while the reader is there.
 * A ResizeObserver re-pins whenever the list or its viewport changes size (streamed text,
 * images loading, folds opening, the composer growing), not only when React state changes.
 * Pinning is instant while following: a smooth scroll still animating when the next chunk
 * arrives looked like "the reader scrolled up" and dropped out of follow mode. The one smooth
 * move is the reader's own send (or the jump button) from further up; it glides, and holds
 * instant pinning back until it lands.
 */
export function useStickToBottom(input: {
  resetKey: string;
  /** Stable identities of the counted rows, in display order. */
  rowIds: readonly string[];
  lastIsOwn: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const prevRows = useRef<readonly string[]>([]);
  const count = input.rowIds.length;
  const prevKey = useRef(input.resetKey);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  // Right after the page opens, the list is still filling: smooth scrolling here reads as the
  // page sliding away under the reader's eyes. Pin instantly until things settle.
  const settlingUntil = useRef(0);
  const gliding = useRef(false);
  const glideFrame = useRef<number | undefined>(undefined);

  const pinning = useRef(false);
  /** Where the list's first row stood, from the top of the viewport, the last time it was pinned;
   * null once the reader has scrolled since. */
  const restTop = useRef<number | null>(null);

  /**
   * Puts the list at its bottom. With `slide`, what the change moved does not jump there: the list
   * starts where it stood and slides the rest of the way on the shared curve, as tweb's list makes
   * room for a message that grew or arrived. The slides of a stream of changes add up on the
   * compositor (composite "add"), so a reply streaming in rises as one steady motion.
   */
  const firstRowTop = useCallback((): number | null => {
    const el = containerRef.current;
    const content = contentRef.current;
    const first = content?.firstElementChild;
    if (!el || !content || !first) return null;
    // Where it stands by layout: a slide playing on the list is not where it is.
    return first.getBoundingClientRect().top - currentShiftY(content) - el.getBoundingClientRect().top;
  }, []);

  const pin = useCallback((slide = false) => {
    const el = containerRef.current;
    if (el === null) return;
    // Writing scrollTop fires a scroll event with the pre-growth geometry, so a new row landing
    // while we follow looked like the reader scrolling away and stopped the follow. Ignore the
    // event we caused ourselves.
    pinning.current = true;
    el.scrollTop = el.scrollHeight;
    const content = contentRef.current;
    const top = firstRowTop();
    if (content && top !== null) {
      const moved = restTop.current === null ? 0 : restTop.current - top;
      restTop.current = top;
      if (slide && moved !== 0 && Math.abs(moved) < el.clientHeight && canMove()) {
        content.animate([{ transform: `translateY(${moved}px)` }, { transform: "none" }], {
          duration: MOVE_MS,
          easing: EASING_Y,
          composite: "add",
        });
      }
    }
    requestAnimationFrame(() => {
      pinning.current = false;
    });
  }, [firstRowTop]);

  /** Mirrors isScrolledUp so the scroll handler can skip no-op updates. */
  const scrolledUpShown = useRef(false);

  const follow = useCallback(() => {
    stuck.current = true;
    scrolledUpShown.current = false;
    setIsScrolledUp(false);
    setUnreadCount(0);
  }, []);

  const endGlide = useCallback(() => {
    if (glideFrame.current !== undefined) cancelAnimationFrame(glideFrame.current);
    glideFrame.current = undefined;
    gliding.current = false;
  }, []);

  /**
   * Eases the list to its bottom, reading the bottom afresh every frame. The bottom keeps moving
   * during a send (the row lands, the composer clears, the docked inset follows a frame later);
   * re-aiming the browser's smooth scroll restarted its easing each time, which read as a stall
   * before the list reached its place. Chasing the live target keeps it one continuous motion.
   */
  const animateToBottom = useCallback(
    (ms: number) => {
      const el = containerRef.current;
      if (!el) return;
      if (glideFrame.current !== undefined) cancelAnimationFrame(glideFrame.current);
      gliding.current = true;
      const from = el.scrollTop;
      const startedAt = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - startedAt) / ms);
        const eased = bezierAt(CURVE_Y, t);
        const target = el.scrollHeight - el.clientHeight;
        const next = from + (target - from) * eased;
        el.scrollTop = el.scrollTop > target ? next : Math.max(el.scrollTop, next);
        if (t < 1) {
          glideFrame.current = requestAnimationFrame(step);
          return;
        }
        glideFrame.current = undefined;
        gliding.current = false;
        if (stuck.current) pin();
      };
      glideFrame.current = requestAnimationFrame(step);
    },
    [pin],
  );

  const glideToBottom = useCallback(() => {
    follow();
    const el = containerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
    // A send from the bottom only travels a row; a jump from far up gets a longer glide.
    animateToBottom(distance > 600 ? GLIDE_MS : MOVE_MS);
  }, [follow, animateToBottom]);

  /**
   * Rows landing while the reader is at the bottom: the list slides up to make room. A catch-up batch,
   * or rows landing while the page is in the background, would play a motion nobody asked for the
   * moment the reader looks again: put the list at the bottom at once.
   */
  const pinNewRows = useCallback((added: number) => {
    pin(performance.now() >= settlingUntil.current && added <= SLIDE_MAX_ROWS);
  }, [pin]);

  /**
   * Opens a conversation at its latest message, every time: not at the first unread one, not where
   * the reader left it. Opening the same chat landed somewhere different each time, and the owner
   * expects the newest message; the 「新消息」 line still marks what came in unread.
   */
  const land = useCallback(() => {
    endGlide();
    settlingUntil.current = performance.now() + 800;
    follow();
    pin();
  }, [endGlide, follow, pin]);

  const handleScroll = useCallback(() => {
    if (pinning.current) return;
    const el = containerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD;
    // Intermediate frames of our own glide are not the reader scrolling away.
    // A glide ends itself on its last frame; ending it here near the bottom stopped it short.
    if (gliding.current) return;
    // The reader moved the list: the next change slides from where it stands now.
    restTop.current = atBottom ? firstRowTop() : null;
    // Scroll fires every frame of a flick. Only touch React state when the answer flips: a
    // same-value setState can still re-render the whole chat column mid-gesture.
    if (stuck.current === atBottom && scrolledUpShown.current === !atBottom) return;
    stuck.current = atBottom;
    scrolledUpShown.current = !atBottom;
    setIsScrolledUp(!atBottom);
    if (atBottom) setUnreadCount(0);
  }, [firstRowTop]);

  useLayoutEffect(() => {
    // Every update of the messages (a delivery mark, a streamed delta) hands over a new array of
    // the same rows. That is no change of the list: what it moved, the ResizeObserver below slides.
    // Pinning here at once took that slide away, so the working line appearing as a send was
    // acknowledged jumped the list 30px in the middle of the send's own slide.
    if (prevKey.current === input.resetKey && sameRows(prevRows.current, input.rowIds)) return;
    const previousRows = prevRows.current;
    const previousCount = previousRows.length;
    const added = count - previousCount;
    const previousTail = previousRows.at(-1);
    const tailIndex = previousTail === undefined ? -1 : input.rowIds.lastIndexOf(previousTail);
    const appended = tailIndex < 0 ? 0 : count - tailIndex - 1;
    const currentTail = input.rowIds.at(-1);
    // An optimistic row swapped for its server id drops previousTail; if the new tail wasn't in
    // the previous list, an own send still landed at the foot and must scroll into view.
    const tailReplaced = tailIndex < 0 && currentTail !== undefined && !previousRows.includes(currentTail);
    prevRows.current = input.rowIds;
    if (prevKey.current !== input.resetKey) {
      // Another conversation: at its latest message.
      prevKey.current = input.resetKey;
      land();
      return;
    }
    if (previousCount === 0 && added > 0) {
      // Opening the page: history arrives in one go. Land before the frame is shown instead of
      // playing a scroll the reader did not ask for.
      land();
      return;
    }
    const canPinNow = stuck.current && !gliding.current && performance.now() - lastUserScrollAt.current > 320;
    if (input.lastIsOwn && (appended > 0 || tailReplaced)) {
      // The owner's own message always lands in view, regardless of follow, glide, or recent scroll.
      if (canPinNow) {
        pinNewRows(added > 0 ? added : appended > 0 ? appended : 1);
      } else {
        glideToBottom();
      }
      return;
    }
    if (appended > 0 && !stuck.current) {
      setUnreadCount((count) => count + appended);
    }
    if (added > 0 && canPinNow) {
      // The new bubble rises from the bottom edge with the list; the owner's own flies in from the
      // composer over that same motion (utils/sendFlight.ts).
      pinNewRows(added);
      return;
    }
    if (canPinNow) {
      // Pin instantly: a smooth glide per streamed/tool row paused the ResizeObserver and then
      // snapped, which read as the bottom jumping around.
      pin();
    }
  }, [count, input.rowIds, input.resetKey, input.lastIsOwn, land, pin, glideToBottom, pinNewRows]);

  // The list is only mounted once there are messages (empty chats show a welcome screen).
  const hasList = count > 0;
  // When the reader last moved the list. A finger lift does not end the gesture: the coast keeps
  // firing scroll events, and writing scrollTop during that coast is what made a flick stop dead.
  // So input stamps the clock and any scroll event close behind it extends the window.
  // Never scrolled yet: a 0 here read as "the reader scrolled at page load", so a chat opened in
  // the first 320ms of a page was never pinned and stayed at the top.
  const lastUserScrollAt = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return;
    const markUserScroll = (event: WheelEvent | TouchEvent) => {
      lastUserScrollAt.current = performance.now();
      // The reader takes over when scrolling up or dragging; downward/zero trackpad momentum
      // at the bottom must not abort an own-send glide before it reaches the new message.
      if (!("deltaY" in event) || event.deltaY < 0) endGlide();
    };
    const extendWhileCoasting = () => {
      // Our own pin and glide fire scroll events; anything else means the list is still moving.
      // Counting the glide as the reader's scroll held pinning off for 320ms after it landed.
      if (pinning.current || gliding.current) return;
      lastUserScrollAt.current = performance.now();
    };
    container.addEventListener("wheel", markUserScroll, { passive: true });
    container.addEventListener("touchmove", markUserScroll, { passive: true });
    container.addEventListener("scroll", extendWhileCoasting, { passive: true });
    // A phone resumes with the socket reconnecting and history reloading; whatever grew meanwhile
    // gets pinned as the page comes back instead of leaving the list short of the latest message.
    const onVisible = () => {
      if (document.visibilityState === "visible" && stuck.current && !gliding.current) pin();
    };
    document.addEventListener("visibilitychange", onVisible);
    // Growth that waited out a gesture is pinned once the gesture is over. Without this the working
    // line, landing just after a send, stayed under the composer until the reply's row re-pinned.
    let afterGesture: ReturnType<typeof setTimeout> | undefined;
    const pinAfterGesture = () => {
      clearTimeout(afterGesture);
      const wait = 320 - (performance.now() - lastUserScrollAt.current);
      afterGesture = setTimeout(() => {
        afterGesture = undefined;
        if (gliding.current || !stuck.current) return;
        if (performance.now() - lastUserScrollAt.current < 320) pinAfterGesture();
        else pin(performance.now() >= settlingUntil.current);
      }, Math.max(0, wait));
    };
    const observer = new ResizeObserver((entries) => {
      // A running glide reads the bottom every frame, so rows landing mid-glide need nothing here.
      if (gliding.current) return;
      // The viewport itself getting shorter (a job chip, the plan card) must re-pin even right
      // after a send: the tail of the list was on screen a moment ago and is now under the card.
      // Only growth of the content waits out a scroll gesture, or a flick would stop dead.
      const viewportChanged = entries.some((entry) => entry.target === container);
      if (!viewportChanged && performance.now() - lastUserScrollAt.current < 320) {
        if (stuck.current) pinAfterGesture();
        return;
      }
      // A reply streaming in, a fold opening, the composer settling after a send: slide, do not jump.
      if (stuck.current) pin(performance.now() >= settlingUntil.current);
    });
    observer.observe(container);
    observer.observe(content);
    return () => {
      clearTimeout(afterGesture);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      container.removeEventListener("wheel", markUserScroll);
      container.removeEventListener("touchmove", markUserScroll);
      container.removeEventListener("scroll", extendWhileCoasting);
    };
  }, [pin, endGlide, input.resetKey, hasList]);

  return { containerRef, contentRef, isScrolledUp, unreadCount, handleScroll, scrollToBottom: glideToBottom };
}
