import { useEffect, type RefObject } from "react";

/**
 * Takes every sibling of a modal layer's host out of the tab order, off the hit test and out of
 * focus(): the browser's own `inert` does all three, so no key handling is needed for the page the
 * layer covers. Markers are dropped again when the layer closes; the host itself stays live.
 */
export function useInertSiblings(hostRef: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const host = hostRef.current;
    const parent = host?.parentElement ?? null;
    if (!active || host === null || parent === null) return;
    const siblings = Array.from(parent.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el !== host
    );
    // The attribute, not the `.inert` property: that is what the browser reads, and jsdom (used by
    // the tests) only has the attribute.
    for (const sibling of siblings) {
      if (!sibling.hasAttribute("inert")) sibling.setAttribute("inert", "");
    }
    return () => {
      for (const sibling of siblings) sibling.removeAttribute("inert");
    };
  }, [hostRef, active]);
}
