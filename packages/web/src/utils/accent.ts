import { useCallback, useSyncExternalStore } from "react";

export type AccentColor = "blue" | "purple" | "green" | "orange" | "rose";

export interface AccentPreset {
  id: AccentColor;
  label: string;
}

export const ACCENT_PRESETS: ReadonlyArray<AccentPreset> = [
  { id: "blue", label: "默认蓝" },
  { id: "purple", label: "罗兰紫" },
  { id: "green", label: "翡翠绿" },
  { id: "orange", label: "琥珀橙" },
  { id: "rose", label: "玫瑰红" },
];

export const DEFAULT_ACCENT: AccentColor = "blue";
export const ACCENT_KEY = "pibot.accent";
const CHANGE_EVENT = "pibot:accent";

function isValidAccent(value: unknown): value is AccentColor {
  return typeof value === "string" && ACCENT_PRESETS.some((p) => p.id === value);
}

/**
 * Reads the persisted theme accent choice from localStorage, falling back to "blue".
 */
export function readAccent(): AccentColor {
  try {
    const val = localStorage.getItem(ACCENT_KEY);
    return isValidAccent(val) ? val : DEFAULT_ACCENT;
  } catch {
    return DEFAULT_ACCENT;
  }
}

/**
 * Applies the accent color preference by setting data-accent on document.documentElement
 * and storing the choice in localStorage.
 */
export function applyAccent(accent: AccentColor): void {
  try {
    if (accent === DEFAULT_ACCENT) {
      localStorage.removeItem(ACCENT_KEY);
    } else {
      localStorage.setItem(ACCENT_KEY, accent);
    }
  } catch {
    // Private mode / storage quota exceeded
  }

  if (typeof document !== "undefined") {
    if (accent === DEFAULT_ACCENT) {
      document.documentElement.removeAttribute("data-accent");
    } else {
      document.documentElement.setAttribute("data-accent", accent);
    }
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === ACCENT_KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * React hook for consuming and updating the theme accent choice across all components.
 */
export function useAccent(): [AccentColor, (accent: AccentColor) => void] {
  const accent = useSyncExternalStore(subscribe, readAccent, () => DEFAULT_ACCENT);
  const setAccent = useCallback((next: AccentColor) => applyAccent(next), []);
  return [accent, setAccent];
}
