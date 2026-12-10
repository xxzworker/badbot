import type RFB from "@novnc/novnc";
import { API_BASE } from "@pibot/protocol";

/** The WebSocket URL of a screen's VNC stream, from its API path (HelperScreenView.stream). */
export function vncUrl(path: string): string {
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}${API_BASE}${path}`;
}

/** noVNC, loaded the first time a screen streams. */
export const loadNoVnc = async (): Promise<typeof RFB> => (await import("@novnc/novnc")).default;
