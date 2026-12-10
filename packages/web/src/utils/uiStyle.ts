import { useCallback, useSyncExternalStore } from "react";

export type UiStyle = "modern" | "classic";

export const UI_STYLE_KEY = "pibot.uiStyle";
const CHANGE_EVENT = "pibot:ui-style";

/**
 * Reads the owner's interface style (设置 → 通用 → 界面风格); it is applied as data-ui-style on <html>.
 * "modern" (default) = Telegram's details (wallpaper, tinted outgoing bubbles, inline times) on BadBot's
 *   floating rounded cards.
 * "classic" = the calm workbench look: grey sidebar that folds to an icon
 *   rail, grey and blue bubbles.
 * Both open a bot's details in the same floating drawer (ChatDetailsPane). docs/ui-design.md has the rules.
 */
export function readUiStyle(): UiStyle {
  try {
    const val = localStorage.getItem(UI_STYLE_KEY);
    return val === "classic" ? "classic" : "modern";
  } catch {
    return "modern";
  }
}

export function writeUiStyle(style: UiStyle): void {
  try {
    localStorage.setItem(UI_STYLE_KEY, style);
  } catch {
    // Private mode / storage full
  }
  applyDomUiStyle(style);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function applyDomUiStyle(style: UiStyle): void {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-ui-style", style);
  }
}

export function applyInitialUiStyle(): void {
  applyDomUiStyle(readUiStyle());
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === UI_STYLE_KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Per-browser interface style; components update immediately on toggle. */
export function useUiStyle(): [UiStyle, (style: UiStyle) => void] {
  const style = useSyncExternalStore(subscribe, readUiStyle, () => "modern" as const);
  const setStyle = useCallback((next: UiStyle) => writeUiStyle(next), []);
  return [style, setStyle];
}
