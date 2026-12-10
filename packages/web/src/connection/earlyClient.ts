import { WsClient } from "./wsClient.js";

/**
 * A signed-in reload is the common case, so the socket handshake starts alongside the auth check
 * instead of after it. Only a browser that was signed in last time opens it early (a signed-out
 * one would just collect a 401); the app takes the socket when it mounts.
 */
const SIGNED_IN_KEY = "pibot.signedIn";
let early: WsClient | null = null;

export function openEarlyClient(): void {
  if (early !== null) return;
  try {
    if (localStorage.getItem(SIGNED_IN_KEY) !== "1") return;
  } catch {
    return;
  }
  early = new WsClient();
  early.connect();
}

/** The socket opened at startup, or a new one. */
export function takeWsClient(): WsClient {
  const client = early ?? new WsClient();
  early = null;
  return client;
}

/** The auth check answered: remember it for the next load, and close an early socket nobody will take. */
export function settleEarlyClient(signedIn: boolean): void {
  try {
    if (signedIn) localStorage.setItem(SIGNED_IN_KEY, "1");
    else localStorage.removeItem(SIGNED_IN_KEY);
  } catch {
    // Private mode: the next load just connects after the auth check.
  }
  if (!signedIn) {
    early?.disconnect();
    early = null;
  }
}
