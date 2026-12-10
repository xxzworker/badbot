import { join, resolve } from "node:path";
import { API_BASE } from "@pibot/protocol";

export function safeMediaPath(dataDir: string, url: string): string | undefined {
  const prefix = `${API_BASE}/media/`;
  const idx = url.indexOf(prefix);
  const sliced = idx >= 0 ? url.slice(idx + prefix.length) : url.replace(/^.*[/\\]/, "");
  const query = sliced.indexOf("?");
  const file = (query >= 0 ? sliced.slice(0, query) : sliced).trim();
  if (file.includes("..") || file.includes("/") || file.includes("\\") || file === "") return undefined;
  const dir = resolve(join(dataDir, "media"));
  const full = resolve(join(dir, file));
  if (!full.startsWith(`${dir}/`) && full !== dir) return undefined;
  return full;
}
