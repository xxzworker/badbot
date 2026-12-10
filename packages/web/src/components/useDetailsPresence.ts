import { useEffect, useRef, useState } from "react";
import type { DetailsView } from "./ChatDetailsPane.js";

/**
 * One motion plus a frame: `--motion-ms` is 300ms in styles/motion.css, and the exit only starts on
 * the frame after the closing class lands, so the pane is kept this long before it unmounts. Same
 * slack as LAYOUT_SHIFT_MS in hooks/useLayoutShift.ts.
 */
export const DETAILS_DRAWER_MOTION_MS = 340;

export interface DetailsPresence {
  /** The page to render: the open one, or the last one while the exit motion runs. */
  view: DetailsView | null;
  /** True while the drawer slides out; it no longer takes clicks and is about to unmount. */
  closing: boolean;
}

/** Keeps the details drawer mounted while it slides out, so open and close both animate. */
export function useDetailsPresence(open: DetailsView | null): DetailsPresence {
  const [view, setView] = useState<DetailsView | null>(open);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (open !== null) {
      setView(open);
      setClosing(false);
      return;
    }
    if (view === null) return;
    setClosing(true);
    const timer = setTimeout(() => {
      setView(null);
      setClosing(false);
    }, DETAILS_DRAWER_MOTION_MS);
    return () => clearTimeout(timer);
  }, [open, view]);

  return { view, closing };
}
