import { useEffect, useState } from "react";

/** `--menu-motion` in styles/tokens.css: how long a modern menu takes to fold back into its button. */
export const MENU_MOTION_MS = 200;

export interface MenuPresence {
  /** Render the menu: it is open, or still folding away. */
  mounted: boolean;
  /** True while it folds away; it no longer takes clicks and is about to unmount. */
  closing: boolean;
}

/**
 * Keeps a menu mounted for `exitMs` after it closes, so the close plays the open motion in reverse
 * (the same idea as useDetailsPresence). 0 unmounts at once, for styles without that motion.
 */
export function useMenuPresence(open: boolean, exitMs: number): MenuPresence {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);

  const closing = !open && mounted && exitMs > 0;
  return { mounted: open || closing, closing };
}
