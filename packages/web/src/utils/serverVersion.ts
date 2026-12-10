import type { HealthzResponse } from "@pibot/protocol";

/**
 * A deploy replaces the bundle an open tab is running, and nothing in the page notices: the
 * hashed chunks it already loaded keep working, so the tab only grows stale. A restart does drop
 * the socket, and the reconnect is the first moment the tab can ask what the server is now
 * running: GET /healthz reports it, the tab remembers the build it loaded with, and a difference
 * offers a "服务端已更新，点击刷新" refresh — never an automatic one,
 * which would wipe the composer and the scroll position mid-conversation.
 */
export const HEALTHZ_PATH = "/healthz";

/** The version the server reports, or undefined when it cannot tell (offline, older build). */
export async function readServerVersion(fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const response = await fetchImpl(HEALTHZ_PATH, { cache: "no-store" });
    if (!response.ok) return undefined;
    const body = (await response.json()) as HealthzResponse;
    const version = body.version;
    return typeof version === "string" && version !== "" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** True only when both sides know their build and they differ: an unknown version is not news. */
export function shouldPromptServerReload(
  loaded: string | undefined,
  running: string | undefined,
): boolean {
  return loaded !== undefined && running !== undefined && loaded !== running;
}
