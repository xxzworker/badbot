import type { HistoryCursor } from "@pibot/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ChatMessage, LibraryItem, LibraryListResult } from "@pibot/protocol";
import { HttpError } from "./errors.js";
import { requirePrincipal } from "./auth-http.js";
import type { HttpDeps } from "./http-deps.js";

/** Pages of history scanned per request; history is cached in memory, so this stays cheap. */
const PAGE_SIZE = 200;
const MAX_PAGES = 50;
const MAX_ITEMS = 500;

const URL_PATTERN = /https?:\/\/[^\s<>"'`，。、；：！？（）【】《》]+/giu;
const TRAILING = /[.,;:!?)\]}>*_~]+$/u;

/** http(s) links in a message, without trailing punctuation or markdown closers. */
export function linksIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    let url = match[0];
    // keep a balanced ")" (wikipedia-style), drop a markdown/link closer
    while (TRAILING.test(url)) {
      const last = url.at(-1);
      if (last === ")" && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
      url = url.slice(0, -1);
    }
    if (url.length > "https://".length) found.push(url);
  }
  return found;
}

/** Files and links of the given messages, newest first, one entry per URL. */
export function collectLibrary(messages: readonly ChatMessage[], max = MAX_ITEMS): LibraryItem[] {
  const seen = new Set<string>();
  const items: LibraryItem[] = [];
  const sorted = [...messages].sort((a, b) => b.createdAt - a.createdAt);
  for (const message of sorted) {
    const base = { messageId: message.id, role: message.role, createdAt: message.createdAt };
    for (const att of message.attachments ?? []) {
      if (seen.has(att.url)) continue;
      seen.add(att.url);
      items.push({
        kind: att.kind,
        url: att.url,
        ...(att.name !== undefined ? { name: att.name } : {}),
        ...(att.generated !== undefined ? { prompt: att.generated.prompt } : {}),
        ...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {}),
        ...(att.size !== undefined ? { size: att.size } : {}),
        ...base,
      });
    }
    for (const url of linksIn(message.text)) {
      if (seen.has(url)) continue;
      seen.add(url);
      items.push({ kind: "link", url, ...base });
    }
    if (items.length >= max) break;
  }
  return items.slice(0, max);
}

export function registerLibraryRoutes(api: FastifyInstance, deps: HttpDeps): void {
  api.get("/bots/:id/library", async (request: FastifyRequest) => {
    requirePrincipal(deps, request);
    const id = (request.params as { id: string }).id;
    if (deps.store.bots.get(id) === undefined) {
      throw new HttpError(404, "not_found", `未找到机器人：${id}`);
    }
    const messages: ChatMessage[] = [];
    let before: HistoryCursor | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = deps.readHistory({
        botId: id,
        dataDir: deps.dataDir,
        limit: PAGE_SIZE,
        ...(before !== undefined ? { before } : {}),
      });
      messages.push(...result.messages);
      const oldest = result.messages[0];
      if (!result.hasMore || oldest === undefined || oldest.id === before?.id) break;
      before = { createdAt: oldest.createdAt, id: oldest.id };
    }
    const body: LibraryListResult = { items: collectLibrary(messages) };
    return body;
  });
}
