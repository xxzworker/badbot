import { useEffect } from "react";

// Layout breakpoints the stylesheet reacts to. When one is crossed the root gets `is-layout-shifting`
// and a `data-layout-shift` token for a moment, which switches on the one-off motion in styles/motion.css.
// Dragging the window inside a layout never matches, so it stays free of animation.
// `style` limits a breakpoint to one UI style: modern flips between pages and side-by-side at 926px,
// classic between phone pages and its drawer at 769px.
const SHIFTS = [
  { query: "(min-width: 926px)", grow: "list-in", shrink: "list-out", style: "modern" },
  { query: "(min-width: 769px)", grow: "page", shrink: "page", style: "classic" },
] as const;

/** Long enough for the 300ms motion in motion.css to finish. */
export const LAYOUT_SHIFT_MS = 340;

/** Starts watching the breakpoints; returns the cleanup. */
export function watchLayoutShift(root: HTMLElement, matchMedia: (query: string) => MediaQueryList): () => void {
  const active = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    active.clear();
    root.classList.remove("is-layout-shifting");
    delete root.dataset["layoutShift"];
  };

  const cleanups = SHIFTS.map(({ query, grow, shrink, style }) => {
    const list = matchMedia(query);
    const onChange = () => {
      if ((root.dataset["uiStyle"] === "classic") !== (style === "classic")) return;
      active.set(query, list.matches ? grow : shrink);
      root.classList.add("is-layout-shifting");
      root.dataset["layoutShift"] = [...new Set(active.values())].join(" ");
      clearTimeout(timer);
      timer = setTimeout(clear, LAYOUT_SHIFT_MS);
    };
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  });

  return () => {
    for (const cleanup of cleanups) cleanup();
    clearTimeout(timer);
    clear();
  };
}

export function useLayoutShift(): void {
  useEffect(() => watchLayoutShift(document.documentElement, (query) => window.matchMedia(query)), []);
}
