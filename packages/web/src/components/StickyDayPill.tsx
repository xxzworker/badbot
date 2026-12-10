import { useEffect, useState } from "react";

/** How long the pill stays after the list stops, as tweb's. */
const IDLE_MS = 1000;

interface Shown {
  label: string;
  top: number;
}

/**
 * The day of what is at the top of the list, in a pill over it while the reader scrolls, as tweb's
 * sticky date (its `is-sticky` / `is-scrolling`): it comes as the list moves and fades a second
 * after it stops. The day dividers in the list are the source: the pill names the last one that has
 * gone up under the top edge, and gives way while the next one comes up to that edge, so the two never
 * stand on top of each other.
 */
export function StickyDayPill({ containerRef }: { containerRef: React.RefObject<HTMLElement | null> }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [scrolling, setScrolling] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let frame: number | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;

    const read = () => {
      frame = undefined;
      const box = container.getBoundingClientRect();
      const top = parseFloat(getComputedStyle(container).paddingTop) || 0;
      const edge = box.top + top;
      let above: HTMLElement | null = null;
      let next: HTMLElement | null = null;
      for (const divider of container.querySelectorAll<HTMLElement>(".chat-date-separator")) {
        const at = divider.getBoundingClientRect();
        if (at.bottom <= edge) above = divider;
        else {
          next = divider;
          break;
        }
      }
      const pill = above?.querySelector(".chat-date-pill");
      // The next divider reaching the edge is the pill now; the floating one makes way.
      const making = next !== null && next.getBoundingClientRect().top < edge + (pill?.getBoundingClientRect().height ?? 0) + 8;
      const label = pill?.textContent ?? "";
      setShown((old) =>
        label === "" || making ? null : old?.label === label && old.top === top ? old : { label, top },
      );
    };

    const onScroll = () => {
      setScrolling(true);
      clearTimeout(idle);
      idle = setTimeout(() => setScrolling(false), IDLE_MS);
      if (frame === undefined) frame = requestAnimationFrame(read);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      clearTimeout(idle);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [containerRef]);

  return (
    <div
      className={scrolling && shown !== null ? "sticky-day is-shown" : "sticky-day"}
      style={{ top: shown?.top ?? 0 }}
      aria-hidden="true"
    >
      {shown !== null && <span className="chat-date-pill">{shown.label}</span>}
    </div>
  );
}
