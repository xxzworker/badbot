import { useCallback, useRef } from "react";

/**
 * Keeps the message list's bottom padding equal to the floating composer's height.
 *
 * The composer is absolutely positioned over the list, so a second line of text (or a job
 * card, or the plan card) makes it taller without the messages moving — it just covers them.
 * Measuring it into a CSS variable lets the list reserve exactly that much.
 *
 * The docked bar is a callback ref: the chat renders it in the welcome screen first and remounts
 * it under the list once messages arrive, and a mount-only effect kept watching the old element.
 */
export function useDockedInset() {
  const bodyRef = useRef<HTMLDivElement>(null);
  const observer = useRef<ResizeObserver | null>(null);

  const dockedRef = useCallback((docked: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (docked === null) return;
    // The bar sits inside the body, so its parent stands in until bodyRef is attached (children first).
    const write = () => {
      (bodyRef.current ?? docked.parentElement)?.style.setProperty("--docked-h", `${String(docked.offsetHeight)}px`);
    };
    // Measured now, before the list lands at its bottom: the observer's first report comes after
    // paint, and the list then slid by the difference from the 72px guess the moment it appeared.
    write();
    observer.current = new ResizeObserver(write);
    observer.current.observe(docked);
  }, []);

  return { bodyRef, dockedRef };
}
