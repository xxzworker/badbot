/**
 * web_search / web_fetch. Idea (rewrite): hermes tools/web_tools.py,
 * DS-Bot ds-bot/web-search.js, openclaw src/web-fetch.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { stringEnum } from "../tool-schema.js";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SearchEngine } from "@pibot/protocol";
import { Type } from "typebox";
import { fenceUntrusted } from "../untrusted.js";
import { abortable, isAbortError, throwIfAborted, userAbortError } from "../abort.js";
import { textToolResult } from "./result.js";

export const WEB_FETCH_TIMEOUT_MS = 15_000;
export const WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;
/** Fetched text stays in the transcript until compaction; the model can ask for more with maxChars. */
export const WEB_FETCH_DEFAULT_CHARS = 6_000;
export const WEB_FETCH_MAX_CHARS = 40_000;
export const WEB_SNIPPET_CHARS = 300;
/** A search result's URL is shown so the model can fetch it; a hostile engine must not stuff the context. */
export const WEB_URL_MAX_CHARS = 2_048;
const SEARCH_TIMEOUT_MS = 15_000;
const WEB_RETRY_HINT = "可以重试一次";
const WEB_BLOCKED_HINT = "这个地址不允许访问，换公开网址或告诉用户";
const WEB_NOT_FOUND_HINT = "页面不存在，换个来源或用 web_search 找正确网址";
const WEB_EMPTY_SEARCH_HINT = "换关键词再搜一次，或直接用 web_fetch 打开可能的网址";
const WEB_SOURCE_HINT = "对方拒绝了请求，不是页面不存在：可以用 bash 的 curl 再试，或换来源";
// Blocked engines do not unblock on a new query: go straight to pages, and only then mention a search service.
const WEB_SEARCH_SETUP_HINT =
  "别换关键词重搜；直接用 web_fetch 打开可能的网址（官方文档、维基百科、GitHub、新闻站）。还不够再告诉用户：在 设置 → 模型 → 搜索 接一个搜索服务，或在模型里填 DeepSeek 密钥，搜索会稳定";

export type InjectedFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface SearchConfig {
  /** The search slot from settings; when omitted or not ready, web_search uses the keyless engines. */
  engine?: SearchEngine;
  apiKey?: string;
  baseUrl?: string;
  /** The chat provider's DeepSeek key; enables DeepSeek's search API (api.deepseek.com/v1/tools/search). */
  deepseekApiKey?: string;
}

/** What the model may pass as web_search.engine. Fixed so the tool schema stays cache-stable. */
export const WEB_SEARCH_ENGINES = ["auto", "deepseek", "brave", "yahoo", "baidu", "duckduckgo"] as const;
export type WebSearchEngine = (typeof WEB_SEARCH_ENGINES)[number];

export interface WebToolDeps {
  fetch: InjectedFetch;
  getSearchConfig: () => SearchConfig;
  /** When true, localhost / RFC1918 / link-local URLs are allowed (tests / PIBOT_FETCH_ALLOW_PRIVATE=1). */
  allowPrivate?: boolean;
  /** web_fetch's fetch; createPublicFetch re-checks the address at connect time. Defaults to fetch. */
  fetchPublic?: InjectedFetch;
  /** hostname -> addresses; defaults to the system resolver (tests inject one to stay offline) */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Skip HTTP and return a canned hit (PIBOT_FAKE_MODEL=1). */
  offline?: boolean;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

const searchSchema = Type.Object({
  query: Type.String({ description: "搜索关键词；搜近期的东西带上年份" }),
  count: Type.Optional(Type.Number({ description: "条数，1 到 10，默认 5" })),
  engine: Type.Optional(
    stringEnum(WEB_SEARCH_ENGINES, { description: "默认 auto（按可用顺序自动切换）；中文/国内内容可用 baidu" }),
  ),
});

const fetchSchema = Type.Object({
  url: Type.String({ description: "要读取的 http(s) 网址" }),
  maxChars: Type.Optional(
    Type.Number({
      description: `返回正文最多字数，默认 ${String(WEB_FETCH_DEFAULT_CHARS)}；截断了就调大，最多 ${String(WEB_FETCH_MAX_CHARS)}`,
    }),
  ),
});

function clip(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

function htmlCharacter(code: number): string {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
    ? String.fromCodePoint(code)
    : "\uFFFD";
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&reg;/gi, "®")
    .replace(/&copy;/gi, "©")
    .replace(/&middot;/gi, "·")
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return htmlCharacter(code);
    })
    .replace(/&#(\d+);/g, (_all, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return htmlCharacter(code);
    });
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function parseIPv4(host: string): [number, number, number, number] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number.parseInt(part, 10);
    if (octet > 255) return undefined;
    octets.push(octet);
  }
  if (octets.length !== 4) return undefined;
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateIPv4(host: string): boolean {
  const ip = parseIPv4(host);
  if (ip === undefined) return false;
  const [a, b] = ip;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT, Tailscale
  // 198.18/15 stays allowed: Clash/Surge fake-IP mode answers every name from it.
  return false;
}

function expandIPv6(host: string): number[] | undefined {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  let value = lower;
  if (value.includes(".")) {
    const colon = value.lastIndexOf(":");
    if (colon < 0) return undefined;
    const mapped = parseIPv4(value.slice(colon + 1));
    if (mapped === undefined) return undefined;
    const [a, b, c, d] = mapped;
    value = `${value.slice(0, colon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const parseGroups = (part: string): number[] | undefined => {
    if (part === "") return [];
    const groups = part.split(":");
    if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;
    return groups.map((group) => Number.parseInt(group, 16));
  };
  const left = parseGroups(halves[0] ?? "");
  const right = parseGroups(halves.length === 2 ? halves[1] ?? "" : "");
  if (left === undefined || right === undefined) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  if (left.length + right.length >= 8) return undefined;
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function isPrivateIPv6(host: string): boolean {
  const groups = expandIPv6(host);
  if (groups === undefined) return false;
  if (groups.every((group) => group === 0) || groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  const prefix = groups.slice(0, 6);
  const embedded =
    prefix.every((group) => group === 0) ||
    (prefix.slice(0, 5).every((group) => group === 0) && prefix[5] === 0xffff) ||
    (prefix.slice(0, 4).every((group) => group === 0) && prefix[4] === 0xffff && prefix[5] === 0) ||
    (prefix[0] === 0x0064 && prefix[1] === 0xff9b && prefix.slice(2).every((group) => group === 0));
  if (!embedded) {
    const first = groups[0] ?? 0;
    return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
  }
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return isPrivateIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
}

/** True when the URL must not be fetched (file:, private IPs, localhost). */
export function isBlockedFetchUrl(raw: string, allowPrivate = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return true;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") return true;
  if (allowPrivate) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (isPrivateIPv4(host) || isPrivateIPv6(host)) return true;
  return false;
}

export function extractReadableText(html: string): string {
  let body = html.replace(/<script[\s\S]*?<\/script>/gi, " ");
  body = body.replace(/<style[\s\S]*?<\/style>/gi, " ");
  body = body.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  body = body.replace(/<(nav|footer|header)[\s\S]*?<\/\1>/gi, " ");
  body = body.replace(/<br\s*\/?>/gi, "\n");
  body = body.replace(/<\/p>/gi, "\n\n");
  body = body.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_all, level: string, inner: string) => {
    const hashes = "#".repeat(Number.parseInt(level, 10));
    return `\n${hashes} ${stripTags(inner)}\n`;
  });
  body = body.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_all, href: string, inner: string) => {
    const label = stripTags(inner);
    if (label === "") return href;
    return `[${label}](${href})`;
  });
  body = body.replace(/<[^>]+>/g, " ");
  body = decodeEntities(body);
  return body.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}

function formatHits(outcome: SearchOutcome | undefined): string {
  if (outcome === undefined) return `没有搜索结果；${WEB_EMPTY_SEARCH_HINT}`;
  const lines = outcome.hits.map(
    (hit, index) =>
      `${index + 1}. ${clip(hit.title, WEB_SNIPPET_CHARS)}\n   ${clip(hit.url, WEB_URL_MAX_CHARS)}\n   ${hit.snippet}`,
  );
  return [`来源：${outcome.label}`, ...lines].join("\n");
}

function webErrorHint(message: string, fallback: string): string {
  if (/query 不能为空|没有搜索结果/i.test(message)) return WEB_EMPTY_SEARCH_HINT;
  if (/拒绝访问|仅允许公网|内网|localhost|重定向目标/i.test(message)) return WEB_BLOCKED_HINT;
  const status = /HTTP\s+(\d{3})/i.exec(message)?.[1];
  if (status !== undefined) {
    const code = Number.parseInt(status, 10);
    if (code === 404 || code === 410) return WEB_NOT_FOUND_HINT;
    if (code === 429 || code >= 500) return WEB_RETRY_HINT;
    if (code >= 400) return WEB_SOURCE_HINT;
  }
  if (/超时|timeout|timed out|fetch failed|network|ECONN|EAI_AGAIN|ENOTFOUND|连接|DNS/i.test(message)) {
    return WEB_RETRY_HINT;
  }
  return fallback;
}

function withWebErrorHint(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes(WEB_RETRY_HINT) ||
    message.includes(WEB_BLOCKED_HINT) ||
    message.includes(WEB_NOT_FOUND_HINT) ||
    message.includes(WEB_EMPTY_SEARCH_HINT) ||
    message.includes(WEB_SOURCE_HINT) ||
    message.includes(WEB_SEARCH_SETUP_HINT)
  ) {
    return message;
  }
  return `${message}；${webErrorHint(message, fallback)}`;
}

function clampCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 5;
  return Math.min(10, Math.max(1, Math.trunc(value)));
}

function clampMaxChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return WEB_FETCH_DEFAULT_CHARS;
  return Math.min(WEB_FETCH_MAX_CHARS, Math.max(200, Math.trunc(value)));
}

async function fetchWithTimeout(
  fetchFn: InjectedFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    return await fetchFn(url, { ...init, signal: combined });
  } catch (error) {
    // The owner stopped the turn: report it as an abort, not as a slow web server.
    if (signal?.aborted === true) throw userAbortError();
    if (timeout.aborted) throw new Error("请求超时");
    throw error;
  }
}

async function requireOk(response: Response, message: string): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel().catch(() => undefined);
  throw new Error(message);
}

async function readCappedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const length = response.headers.get("content-length");
  if (length !== null) {
    const size = Number.parseInt(length, 10);
    if (Number.isFinite(size) && size > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("内容超过 2 MB 上限");
    }
  }
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("内容超过 2 MB 上限");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  return (await readCappedBytes(response, maxBytes)).toString("utf8");
}

/** A <meta charset> in the first 4 KB, read as latin1 so the tag itself always stays ASCII. */
function charsetFromMeta(bytes: Buffer): string | undefined {
  return /<meta[^>]+charset\s*=\s*["']?([^"'\s/>;]+)/i.exec(bytes.subarray(0, 4096).toString("latin1"))?.[1];
}

/**
 * Older Chinese and Japanese pages are still GBK / Shift_JIS; the header or the <meta> tag says so.
 * TextDecoder knows those labels; an unknown label falls back to UTF-8.
 */
function decodeBody(bytes: Buffer, contentType: string): string {
  const declared = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)?.[1] ?? charsetFromMeta(bytes);
  if (declared !== undefined) {
    try {
      return new TextDecoder(declared).decode(bytes);
    } catch {
      // Not a label Node knows: keep going with the UTF-8 default.
    }
  }
  return bytes.toString("utf8");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function unwrapUddg(url: string): string {
  try {
    const parsed = new URL(url);
    const uddg = parsed.searchParams.get("uddg");
    if (uddg !== null && uddg !== "") return uddg;
  } catch {
    return url;
  }
  return url;
}

export function parseDuckDuckGoHtml(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const blockRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(html)) !== null && hits.length < limit) {
    const href = unwrapUddg(decodeEntities(match[1] ?? ""));
    const title = stripTags(match[2] ?? "");
    if (title === "" || href === "") continue;
    const after = html.slice(match.index, match.index + 1200);
    const snippetMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|span|div)>/i.exec(after);
    const snippet = clip(snippetMatch ? stripTags(snippetMatch[1] ?? "") : "", WEB_SNIPPET_CHARS);
    hits.push({ title, url: href, snippet });
  }
  return hits;
}

function hitsFromUnknownList(value: unknown, limit: number, snippetKeys: readonly string[]): SearchHit[] {
  if (!Array.isArray(value)) return [];
  const hits: SearchHit[] = [];
  for (const item of value) {
    if (hits.length >= limit) break;
    const record = asRecord(item);
    const title = readString(record, "title") ?? readString(record, "name") ?? "";
    const url = readString(record, "url") ?? readString(record, "link") ?? "";
    if (title === "" || url === "") continue;
    let snippet = "";
    for (const key of snippetKeys) {
      const text = readString(record, key);
      if (text !== undefined) {
        snippet = clip(text, WEB_SNIPPET_CHARS);
        break;
      }
    }
    hits.push({ title, url, snippet });
  }
  return hits;
}

async function searchTavily(
  deps: WebToolDeps,
  query: string,
  count: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const response = await fetchWithTimeout(
    deps.fetch,
    "https://api.tavily.com/search",
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ api_key: apiKey, query, max_results: count }),
    },
    SEARCH_TIMEOUT_MS,
    signal,
  );
  await requireOk(response, `Tavily 失败（HTTP ${response.status}）`);
  const parsed: unknown = JSON.parse(await readCapped(response, WEB_FETCH_MAX_BYTES));
  return hitsFromUnknownList(asRecord(parsed)?.["results"], count, ["content", "snippet"]);
}

async function searchBrave(
  deps: WebToolDeps,
  query: string,
  count: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${String(count)}`;
  const response = await fetchWithTimeout(
    deps.fetch,
    url,
    { headers: { accept: "application/json", "X-Subscription-Token": apiKey } },
    SEARCH_TIMEOUT_MS,
    signal,
  );
  await requireOk(response, `Brave 失败（HTTP ${response.status}）`);
  const parsed: unknown = JSON.parse(await readCapped(response, WEB_FETCH_MAX_BYTES));
  const web = asRecord(asRecord(parsed)?.["web"]);
  return hitsFromUnknownList(web?.["results"], count, ["description", "snippet"]);
}

async function searchSearxng(
  deps: WebToolDeps,
  query: string,
  count: number,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const root = baseUrl.replace(/\/$/, "");
  const url = `${root}/search?q=${encodeURIComponent(query)}&format=json`;
  const response = await fetchWithTimeout(
    deps.fetch,
    url,
    { headers: { accept: "application/json" } },
    SEARCH_TIMEOUT_MS,
    signal,
  );
  await requireOk(response, `SearXNG 失败（HTTP ${response.status}）`);
  const parsed: unknown = JSON.parse(await readCapped(response, WEB_FETCH_MAX_BYTES));
  return hitsFromUnknownList(asRecord(parsed)?.["results"], count, ["content", "snippet"]);
}

async function searchDeepSeek(
  deps: WebToolDeps,
  query: string,
  count: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const response = await fetchWithTimeout(
    deps.fetch,
    "https://api.deepseek.com/v1/tools/search",
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: query.slice(0, 128), count }),
    },
    SEARCH_TIMEOUT_MS,
    signal,
  );
  await requireOk(response, `DeepSeek 搜索失败（HTTP ${response.status}）`);
  const parsed: unknown = JSON.parse(await readCapped(response, WEB_FETCH_MAX_BYTES));
  return hitsFromUnknownList(asRecord(parsed)?.["results"], count, ["summary", "snippet"]);
}

/** Keyless engines answer browsers; a bot UA gets a captcha or junk results. */
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SCRAPE_TIMEOUT_MS = 8_000;

async function fetchSearchPage(
  deps: WebToolDeps,
  label: string,
  url: string,
  signal?: AbortSignal,
): Promise<{ status: number; html: string; finalUrl: string }> {
  const response = await fetchWithTimeout(
    deps.fetch,
    url,
    { headers: { accept: "text/html", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8", "user-agent": BROWSER_UA } },
    SCRAPE_TIMEOUT_MS,
    signal,
  );
  await requireOk(response, `${label} 失败（HTTP ${response.status}）`);
  return { status: response.status, html: await readCapped(response, WEB_FETCH_MAX_BYTES), finalUrl: response.url };
}

/**
 * A keyless engine that wants a captcha answers 200 with a challenge page (Baidu even redirects to
 * another host). Parsed, that is zero hits, which read as "nothing found" and sent the model off to
 * rephrase. With no hits, a challenge page or a hop to another site is the engine failing instead.
 */
async function scrapeSearch(
  deps: WebToolDeps,
  label: string,
  url: string,
  parse: (html: string, limit: number) => SearchHit[],
  count: number,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const page = await fetchSearchPage(deps, label, url, signal);
  const hits = parse(page.html, count);
  if (hits.length > 0) return hits;
  const movedAway = page.finalUrl !== "" && new URL(page.finalUrl).hostname !== new URL(url).hostname;
  if (movedAway || /captcha|安全验证|百度安全|ds_svcp|anomaly-modal/i.test(page.html)) {
    throw new Error(`${label} 拦截了请求（要人机验证）`);
  }
  return hits;
}

/** Text of an HTML fragment that may be cut mid-tag. */
function fragmentText(html: string, max: number): string {
  const body = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*$/, "");
  return clip(stripTags(body), max);
}

function pushHit(hits: SearchHit[], title: string, url: string, snippet: string): void {
  if (title === "" || !/^https?:\/\//i.test(url) || hits.some((hit) => hit.url === url)) return;
  hits.push({ title, url, snippet: clip(snippet, WEB_SNIPPET_CHARS) });
}

export function parseBraveHtml(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const block of html.split('data-type="web"').slice(1)) {
    if (hits.length >= limit) break;
    const href = /<a[^>]*href="([^"]+)"/.exec(block)?.[1] ?? "";
    const title = /class="title[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)?.[1] ?? "";
    const snippet = /class="content[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)?.[1] ?? "";
    pushHit(hits, stripTags(title), decodeEntities(href), stripTags(snippet));
  }
  return hits;
}

/** Yahoo links go through r.search.yahoo.com/.../RU=<encoded target>/RK=... */
function unwrapYahoo(url: string): string {
  const target = /\/RU=([^/]+)\//.exec(url)?.[1];
  if (target === undefined) return url;
  try {
    return decodeURIComponent(target);
  } catch {
    return url;
  }
}

export function parseYahooHtml(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const block of html.split('class="dd algo').slice(1)) {
    if (hits.length >= limit) break;
    const href = /<a[^>]*href="([^"]+)"/.exec(block)?.[1] ?? "";
    const title = /<h3[^>]*>([\s\S]*?)<\/h3>/.exec(block)?.[1] ?? "";
    const snippet = /class="compText[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)?.[1] ?? "";
    pushHit(hits, stripTags(title), unwrapYahoo(decodeEntities(href)), stripTags(snippet));
  }
  return hits;
}

/**
 * Baidu result links are redirects; the `mu` attribute carries the real URL.
 * `result-op` cards are widgets (related searches, citations) and are skipped.
 */
export function parseBaiduHtml(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const cards = [...html.matchAll(/class="(result|result-op) c-container/g)];
  for (const [index, card] of cards.entries()) {
    if (hits.length >= limit) break;
    if (card[1] !== "result") continue;
    const block = html.slice(card.index, cards[index + 1]?.index ?? html.length);
    const href = /\bmu="([^"]+)"/.exec(block)?.[1] ?? "";
    const title = /<h3[^>]*>([\s\S]*?)<\/h3>/.exec(block)?.[1] ?? "";
    const at = block.indexOf("summary-text_");
    const rest = at === -1 ? "" : block.slice(at, at + 3000);
    pushHit(hits, stripTags(title), decodeEntities(href), fragmentText(rest.slice(rest.indexOf(">") + 1), WEB_SNIPPET_CHARS));
  }
  return hits;
}

async function searchDuckDuckGo(
  deps: WebToolDeps,
  query: string,
  count: number,
  signal?: AbortSignal,
): Promise<SearchHit[]> {
  const page = await fetchSearchPage(
    deps,
    "DuckDuckGo",
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    signal,
  );
  // A bot check comes back as 202 with an anomaly page and no results.
  if (page.status === 202 || page.html.includes("anomaly-modal")) throw new Error("DuckDuckGo 拦截了请求");
  return parseDuckDuckGoHtml(page.html, count);
}

interface SearchBackend {
  engine: WebSearchEngine | "settings";
  label: string;
  run: () => Promise<SearchHit[]>;
}

/** Ready backends in auto order: the settings slot, DeepSeek, then the keyless engines. */
function searchBackends(deps: WebToolDeps, query: string, count: number, signal?: AbortSignal): SearchBackend[] {
  const config = deps.getSearchConfig();
  const q = encodeURIComponent(query);
  const backends: SearchBackend[] = [];
  if (config.engine === "tavily" && config.apiKey !== undefined) {
    const apiKey = config.apiKey;
    backends.push({ engine: "settings", label: "Tavily", run: () => searchTavily(deps, query, count, apiKey, signal) });
  }
  if (config.engine === "searxng" && config.baseUrl !== undefined && config.baseUrl.trim() !== "") {
    const baseUrl = config.baseUrl;
    backends.push({ engine: "settings", label: "SearXNG", run: () => searchSearxng(deps, query, count, baseUrl, signal) });
  }
  const braveApiKey = config.engine === "brave" ? config.apiKey : undefined;
  if (braveApiKey !== undefined) {
    backends.push({ engine: "brave", label: "Brave", run: () => searchBrave(deps, query, count, braveApiKey, signal) });
  }
  if (config.deepseekApiKey !== undefined) {
    const apiKey = config.deepseekApiKey;
    backends.push({ engine: "deepseek", label: "DeepSeek", run: () => searchDeepSeek(deps, query, count, apiKey, signal) });
  }
  backends.push({
    engine: "yahoo",
    label: "Yahoo",
    run: () => scrapeSearch(deps, "Yahoo", `https://search.yahoo.com/search?p=${q}`, parseYahooHtml, count, signal),
  });
  if (braveApiKey === undefined) {
    backends.push({
      engine: "brave",
      label: "Brave",
      run: () => scrapeSearch(deps, "Brave", `https://search.brave.com/search?q=${q}&source=web`, parseBraveHtml, count, signal),
    });
  }
  backends.push(
    { engine: "duckduckgo", label: "DuckDuckGo", run: () => searchDuckDuckGo(deps, query, count, signal) },
    {
      engine: "baidu",
      label: "百度",
      run: () => scrapeSearch(deps, "百度", `https://www.baidu.com/s?wd=${q}`, parseBaiduHtml, count, signal),
    },
  );
  return backends;
}

interface SearchOutcome {
  label: string;
  hits: SearchHit[];
}

/**
 * Tries the chosen engine first, then the rest in auto order, until one returns hits.
 * Engines that are down, blocked or rate-limited just hand over to the next one.
 */
async function runSearch(
  deps: WebToolDeps,
  query: string,
  count: number,
  engine: WebSearchEngine,
  signal?: AbortSignal,
): Promise<SearchOutcome | undefined> {
  if (deps.offline === true) {
    const hits = [{ title: "（离线演示）", url: "https://example.com", snippet: clip(query, WEB_SNIPPET_CHARS) }];
    return { label: "离线", hits };
  }
  const backends = searchBackends(deps, query, count, signal);
  const chosen = backends.filter((backend) => backend.engine === engine);
  const ordered = [...chosen, ...backends.filter((backend) => backend.engine !== engine)];
  const failures: string[] = [];
  for (const backend of ordered) {
    // One stopped turn must not be retried engine by engine.
    throwIfAborted(signal);
    try {
      const hits = await backend.run();
      if (hits.length > 0) return { label: backend.label, hits };
    } catch (error) {
      throwIfAborted(signal);
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  // Every engine erroring means search itself is unavailable, not that the query found nothing.
  if (failures.length === ordered.length) {
    const transient = failures.every((message) => webErrorHint(message, "") === WEB_RETRY_HINT);
    const hint = transient ? WEB_RETRY_HINT : WEB_SEARCH_SETUP_HINT;
    throw new Error(`所有搜索引擎都不可用（${[...new Set(failures)].join("；")}）；${hint}`);
  }
  return undefined;
}

function truncateWithMarker(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 6))}\n[已截断]`;
}

const MAX_REDIRECTS = 5;

export function isPrivateAddress(address: string): boolean {
  return isIP(address) === 6 ? isPrivateIPv6(address) : isPrivateIPv4(address);
}

/**
 * A public-looking name can still point inside (169.254.169.254.nip.io, an A record of
 * 127.0.0.1). Resolve it and refuse if any address is private. A resolver that changes its
 * answer between this lookup and the connect is caught by fetchPublic (createPublicFetch).
 */
async function assertPublicHost(deps: WebToolDeps, url: string, signal?: AbortSignal): Promise<void> {
  if (deps.allowPrivate === true) return;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return; // literals were checked by isBlockedFetchUrl
  const resolve =
    deps.resolve ?? (async (name: string) => (await lookup(name, { all: true })).map((entry) => entry.address));
  let addresses: string[];
  try {
    addresses = await abortable(resolve(host), signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new Error(`找不到这个网站：${host}`);
  }
  if (addresses.some(isPrivateAddress)) throw new Error("拒绝访问内网地址（仅允许公网 http/https）");
}

/** Follows redirects by hand so every hop is re-checked against the private-address block list. */
async function fetchFollowingSafeRedirects(deps: WebToolDeps, url: string, signal?: AbortSignal): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    throwIfAborted(signal);
    await assertPublicHost(deps, current, signal);
    const response = await fetchWithTimeout(
      deps.fetchPublic ?? deps.fetch,
      current,
      {
        redirect: "manual",
        headers: { accept: "text/html,application/json,text/plain,*/*", "user-agent": "pibot/0.1" },
      },
      WEB_FETCH_TIMEOUT_MS,
      signal,
    );
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    await response.body?.cancel().catch(() => undefined);
    const next = new URL(location, current).toString();
    if (isBlockedFetchUrl(next, deps.allowPrivate === true)) {
      throw new Error("拒绝访问重定向目标（仅允许公网 http/https）");
    }
    current = next;
  }
  throw new Error("重定向次数过多");
}

export function createWebSearchTool(deps: WebToolDeps) {
  return defineTool({
    name: "web_search",
    label: "联网搜索",
    description:
      "在网上搜索，返回标题、网址和摘要。需要最新事实、新闻或自己不确定的资料时用；本机文件不用它。"
      + "搜近期的东西在关键词里带上年份。搜不到不代表没有，换个关键词，或直接用 web_fetch 打开可能的网址。",
    parameters: searchSchema,
    async execute(_id, params, signal) {
      throwIfAborted(signal);
      try {
        const query = params.query.trim();
        if (query === "") throw new Error("query 不能为空");
        const outcome = await runSearch(deps, query, clampCount(params.count), params.engine ?? "auto", signal);
        return textToolResult(fenceUntrusted("web_search", formatHits(outcome)));
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new Error(withWebErrorHint(error, WEB_RETRY_HINT));
      }
    },
  });
}

export function createWebFetchTool(deps: WebToolDeps) {
  return defineTool({
    name: "web_fetch",
    label: "读取网页",
    description:
      "读取一个 http(s) 网页或 JSON/文本，转成可读正文。只读、不带登录态：要登录才看得到的页面读不到，file:、内网、"
      + "localhost、PDF 和音视频也读不了。返回 403 或拦截页不代表页面不存在，可以用 bash 的 curl 再试一次。",
    parameters: fetchSchema,
    async execute(_id, params, signal) {
      throwIfAborted(signal);
      try {
        const url = params.url.trim();
        if (url === "") throw new Error("url 不能为空");
        if (isBlockedFetchUrl(url, deps.allowPrivate === true)) {
          throw new Error("拒绝访问该地址（仅允许公网 http/https）");
        }
        const response = await fetchFollowingSafeRedirects(deps, url, signal);
        await requireOk(response, `读取失败（HTTP ${response.status}）`);
        const bytes = await readCappedBytes(response, WEB_FETCH_MAX_BYTES);
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        const raw = decodeBody(bytes, contentType);
        let body: string;
        if (contentType.includes("application/json")) {
          try {
            body = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            body = raw;
          }
        } else if (contentType.includes("text/html") || /<html[\s>]/i.test(raw)) {
          body = extractReadableText(raw);
        } else {
          body = raw;
        }
        const maxChars = clampMaxChars(params.maxChars);
        return textToolResult(fenceUntrusted("web_fetch", truncateWithMarker(body, maxChars)));
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new Error(withWebErrorHint(error, WEB_RETRY_HINT));
      }
    },
  });
}

export function createWebTools(deps: WebToolDeps): ToolDefinition[] {
  return [createWebSearchTool(deps), createWebFetchTool(deps)];
}
