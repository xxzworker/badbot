import { BROWSER_SCREEN_PAGE } from "@pibot/protocol";
/** App routes. Use these constants instead of string literals so links stay in sync. */
export const ROUTES = {
  chat: (botId: string) => `/chat/${encodeURIComponent(botId)}`,
  room: (roomId: string) => `/rooms/${encodeURIComponent(roomId)}`,
  bot: (botId: string) => `/bots/${encodeURIComponent(botId)}`,
  botLibrary: (botId: string) => `/bots/${encodeURIComponent(botId)}/library`,
  botMemory: (botId: string) => `/bots/${encodeURIComponent(botId)}/memory`,
  botSchedule: (botId: string) => `/bots/${encodeURIComponent(botId)}/schedule`,
  login: "/login",
  setup: "/setup",
  settings: {
    /** Phone: the list of sections. Wider screens open 通用 here. */
    home: "/settings",
    profile: "/settings/profile",
    account: "/settings/account",
    general: "/settings/general",
    bots: "/settings/bots",
    bot: (botId: string) => `/settings/bots/${encodeURIComponent(botId)}`,
    machines: "/settings/machines",
    memory: "/settings/memory",
    models: "/settings/models",
    channels: "/settings/channels",
    mcp: "/settings/mcp",
    security: "/settings/security",
    data: "/settings/data",
    usage: "/settings/usage",
  },
} as const;

/** A malformed bookmark must reach the route fallback instead of throwing during render. */
export function decodeRouteId(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Every screen owns one of these shapes. Anything else is a broken link, not the chat shell with a
 * wrong URL: the app shows 这页不存在 instead of the last conversation the owner happened to open.
 */
export function isKnownPath(pathname: string): boolean {
  if (decodeRouteId(pathname) === null) return false;
  if (pathname === "/" || pathname === "/login" || pathname === "/setup" || pathname === BROWSER_SCREEN_PAGE) return true;
  if (pathname === "/settings" || pathname.startsWith("/settings/")) return true;
  return /^\/(?:chat|rooms|bots)\/[^/]+/.test(pathname);
}

/** Old paths that moved into the settings center. */
export function legacyRedirect(pathname: string, hash: string): string | null {
  if (pathname === "/me")
    return hash === "#memory"
      ? ROUTES.settings.memory
      : ROUTES.settings.profile;
  // 资料库 moved from bot settings onto the bot profile.
  const lib = /^\/settings\/bots\/([^/]+)\/library\/?$/.exec(pathname);
  if (lib) return `/bots/${lib[1]}/library`;
  if (pathname === "/settings/") return ROUTES.settings.home;
  return null;
}
