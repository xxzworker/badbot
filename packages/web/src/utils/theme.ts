import type { ThemePreference } from "@pibot/protocol";

export type ResolvedTheme = "light" | "dark";

/**
 * Per-browser copy of the owner's explicit choice, applied by the bootstrap script in
 * index.html before the first paint (the stylesheet alone can only see the system preference).
 */
export const THEME_KEY = "pibot.theme";

/**
 * Resolves a ThemePreference ("light" | "dark" | "system") into an explicit "light" or "dark".
 * @param pref The user's preference
 * @param systemPrefersDark Optional override for unit testing or server-side fallback
 */
export function resolveTheme(
  pref: ThemePreference,
  systemPrefersDark?: boolean
): ResolvedTheme {
  if (pref === "light") return "light";
  if (pref === "dark") return "dark";

  const isDark =
    systemPrefersDark !== undefined
      ? systemPrefersDark
      : typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-color-scheme: dark)").matches;

  return isDark ? "dark" : "light";
}

/**
 * Mirrors an explicit choice for the next first paint. "system" clears it: the media query in
 * tokens.css is already right then, and a stored value could go stale when the OS theme changes.
 */
export function rememberThemePreference(pref: ThemePreference): void {
  try {
    if (pref === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, pref);
  } catch {
    // Private mode / storage full: one paint in the system theme, then the owner's own.
  }
}

/**
 * Colour of the browser/PWA chrome (the address bar on Android, the splash surround) per theme.
 * Mirrors `--canvas` in styles/tokens.css: the dark value is the page the chat wallpaper sits on.
 * index.html carries the same two values for the pre-paint script, which cannot read the sheet.
 */
const THEME_COLOR: Record<ResolvedTheme, string> = { light: "#ffffff", dark: "#0f151b" };

/** Points <meta name="theme-color"> at the resolved theme; without it dark keeps a white bar. */
function applyThemeColor(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLOR[resolved];
}

/**
 * Applies the resolved theme to document.documentElement (data-theme attribute).
 */
export function applyTheme(pref: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(pref);
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", resolved);
  }
  applyThemeColor(resolved);
  rememberThemePreference(pref);
  return resolved;
}
