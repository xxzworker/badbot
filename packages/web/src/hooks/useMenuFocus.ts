import { useCallback, useEffect, useRef } from "react";
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from "react";

/** Items are real buttons, so Enter and Space stay native and only the roving focus is ours. */
const ITEM_SELECTOR = "[role='menuitem']:not([disabled])";

export interface MenuFocus {
  menuRef: RefObject<HTMLDivElement>;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onFocus: (event: ReactFocusEvent<HTMLDivElement>) => void;
}

/**
 * Roving focus for a menu of buttons, shared by the sidebar row menu and the message menu: opening
 * moves focus to the first item, arrow keys walk the items and wrap around, Escape closes the menu
 * and hands the keyboard back to the control that opened it. Enter and Space need no handling here
 * because every item is a `<button>`.
 */
export function useMenuFocus(open: boolean, onClose: () => void): MenuFocus {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const items = useCallback((): HTMLElement[] => {
    const root = menuRef.current;
    return root === null ? [] : Array.from(root.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
  }, []);

  const focusItem = useCallback((list: readonly HTMLElement[], index: number) => {
    const item = list[index];
    if (item === undefined) return;
    // Roving tab stop: whichever item holds the focus is the one Tab reaches on the way in.
    list.forEach((el, i) => {
      el.tabIndex = i === index ? 0 : -1;
    });
    item.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    focusItem(items(), 0);
  }, [focusItem, items, open]);

  const onFocus = useCallback(
    (event: ReactFocusEvent<HTMLDivElement>) => {
      const list = items();
      const index = list.indexOf(event.target as HTMLElement);
      if (index === -1) return;
      list.forEach((el, i) => {
        el.tabIndex = i === index ? 0 : -1;
      });
    },
    [items],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const list = items();
      if (list.length === 0) return;
      const current = list.indexOf(document.activeElement as HTMLElement);
      const from = current === -1 ? 0 : current;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        focusItem(list, (from + 1) % list.length);
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        focusItem(list, (from - 1 + list.length) % list.length);
      } else if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      }
    },
    [focusItem, items],
  );

  return { menuRef, onKeyDown, onFocus };
}
