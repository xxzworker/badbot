import { API_BASE } from "@pibot/protocol";

/** The small copy of a stored picture, for chat and the library; the server sends the picture itself when it has none. */
export function thumbnailUrl(url: string): string {
  return url.startsWith(`${API_BASE}/media/`) && !url.includes("?") ? `${url}?thumb` : url;
}
