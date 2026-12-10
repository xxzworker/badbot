import { useEffect, useRef } from "react";
import { hasBlockingOverlay } from "../hooks/useChatKeyboard.js";

/**
 * Escape closes the layer it is mounted for, but only while that layer is the topmost one: an open
 * menu, a dialog or the lightbox takes the key first, so one press never closes two layers at once.
 */
export function useEscapeToClose(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    // A layer above may close itself while this key is being dispatched (the ⋮ menu does exactly
    // that), so the stack is read on the way down, before anything had a chance to remove itself.
    let blocked = false;
    const snapshot = (event: KeyboardEvent) => {
      if (event.key === "Escape") blocked = hasBlockingOverlay();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (blocked) return;
      onCloseRef.current();
    };
    window.addEventListener("keydown", snapshot, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", snapshot, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);
}
