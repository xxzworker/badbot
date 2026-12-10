import { useCallback, useSyncExternalStore } from "react";

/** "bot" = chat only (whole bubbles, one activity line); "debug" = streaming text and every tool call. */
export type DisplayMode = "bot" | "debug";

export const DISPLAY_MODE_KEY = "pibot.displayMode";
const CHANGE_EVENT = "pibot:display-mode";

export function readDisplayMode(): DisplayMode {
  try {
    return localStorage.getItem(DISPLAY_MODE_KEY) === "debug" ? "debug" : "bot";
  } catch {
    return "bot";
  }
}

export function writeDisplayMode(mode: DisplayMode): void {
  try {
    localStorage.setItem(DISPLAY_MODE_KEY, mode);
  } catch {
    // Private mode / storage full: the choice just does not persist.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === DISPLAY_MODE_KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Per-browser display mode; every user of the hook updates at once when it changes. */
export function useDisplayMode(): [DisplayMode, (mode: DisplayMode) => void] {
  const mode = useSyncExternalStore(subscribe, readDisplayMode, () => "bot" as const);
  const setMode = useCallback((next: DisplayMode) => writeDisplayMode(next), []);
  return [mode, setMode];
}
