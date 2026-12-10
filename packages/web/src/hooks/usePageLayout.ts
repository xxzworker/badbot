import { useSyncExternalStore } from "react";
import { readUiStyle, useUiStyle, type UiStyle } from "../utils/uiStyle.js";

/**
 * Narrow layout: the chat list and the chat are separate full pages and exactly one is on screen.
 * Wide layout: list and chat sit side by side. The modern style flips at 925/926px (styles/chat.css,
 * styles/layout.css, styles/motion.css use the same number); classic keeps its older 768px phone breakpoint.
 */
export function pageLayoutQuery(style: UiStyle): string {
  return style === "modern" ? "(max-width: 925px)" : "(max-width: 768px)";
}

/** True while the list and the chat are separate pages. */
export function isPageLayout(): boolean {
  return window.matchMedia(pageLayoutQuery(readUiStyle())).matches;
}

/** Like isPageLayout, but re-renders when the window crosses the breakpoint or the style changes. */
export function usePageLayout(): boolean {
  const [style] = useUiStyle();
  const query = pageLayoutQuery(style);
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}
