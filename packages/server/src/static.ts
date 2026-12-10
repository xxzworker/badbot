import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, join, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { API_BASE, type ApiError } from "@pibot/protocol";
import type { BrandingService } from "./branding.js";

/**
 * Serves the built web app (packages/web/dist) from the API server so a
 * deployment is one process on one port. No @fastify/static: the surface is
 * small and we want exact control over caching.
 *
 * - /assets/* are content-hashed by Vite: cached for a year, immutable.
 * - index.html, sw.js and the manifest are always revalidated, so a deploy
 *   takes effect on the next load.
 * - Unknown paths without a file extension fall back to index.html (SPA routes
 *   like /chat/main or /settings/bots). Unknown /api paths stay JSON 404s.
 * - Scripts and styles have .br / .gz copies written at build time; the smallest
 *   one the browser accepts is sent, so a proxy has nothing left to compress.
 */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const NO_CACHE_FILES = new Set(["index.html", "sw.js", "service-worker.js", "manifest.webmanifest"]);

/** Build-time copies, best first (packages/web/vite.config.ts). */
const PRECOMPRESSED = [
  { encoding: "br", suffix: ".br" },
  { encoding: "gzip", suffix: ".gz" },
] as const;

/** Content codings the request accepts; a coding listed with q=0 is refused. */
function acceptedEncodings(header: string | string[] | undefined): Set<string> {
  const accepted = new Set<string>();
  const value = Array.isArray(header) ? header.join(",") : header ?? "";
  for (const part of value.split(",")) {
    const [name = "", ...params] = part.split(";").map((piece) => piece.trim().toLowerCase());
    const refused = params.some((param) => /^q=0(\.0*)?$/.test(param));
    if (name !== "" && !refused) accepted.add(name);
  }
  return accepted;
}

export interface WebAppOptions {
  /** directory containing index.html (usually packages/web/dist) */
  webDir: string;
  /** runtime branding service for index.html, manifest.webmanifest and sw.js */
  branding?: BrandingService;
}

/** The real directory behind webDir: a dist path may itself be a symlink (e.g. /var on macOS). */
function realWebRoot(webDir: string): string {
  try {
    return realpathSync(resolve(webDir));
  } catch {
    return resolve(webDir);
  }
}

/** Resolve a request path inside webDir; undefined when it escapes or is not a file. */
export function resolveWebFile(webDir: string, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0] ?? "");
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  // The build output has no hidden files: a .env or .git left in the web dir must not
  // become downloadable. This also rejects ".." before it can climb anywhere.
  for (const segment of decoded.split("/")) {
    if (segment !== "" && segment !== "." && segment.startsWith(".")) return undefined;
  }
  try {
    const root = realWebRoot(webDir);
    // realpath on the target too: a symlink inside the web dir must not read outside it.
    const full = realpathSync(resolve(join(root, decoded)));
    if (full !== root && !full.startsWith(root + sep)) return undefined;
    return statSync(full).isFile() ? full : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Defence in depth for bot-written markdown: only the app's own scripts run, and the page
 * cannot be framed. Images may come from anywhere the bot links (https, data, blob).
 */
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Every image the UI shows is served from /media; no remote images means an injected one
  // cannot carry data out in its URL.
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
];

export const CONTENT_SECURITY_POLICY = CSP_DIRECTIVES.join("; ");

/** Inline <script> bodies: the theme bootstrap in index.html, which must run before first paint. */
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi;

/**
 * The base policy plus a hash per inline script in the html we are about to send. Computing it
 * from the file keeps the policy and the markup from drifting apart.
 */
export function contentSecurityPolicy(html: string): string {
  const hashes: string[] = [];
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const body = match[1] ?? "";
    if (body.trim() === "") continue;
    hashes.push(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  if (hashes.length === 0) return CONTENT_SECURITY_POLICY;
  return CSP_DIRECTIVES.map((directive) =>
    directive.startsWith("script-src ") ? `${directive} ${hashes.join(" ")}` : directive,
  ).join("; ");
}

interface CachedVariant {
  encoding: string;
  bytes: Buffer;
  etag: string;
}

interface CachedFile {
  mtimeMs: number;
  size: number;
  type: string;
  cacheControl: string;
  csp?: string;
  raw: Buffer;
  rawEtag: string;
  variants: CachedVariant[];
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (raw.trim() === "*") return true;
  const target = etag.replace(/^W\//i, "");
  for (const part of raw.split(",")) {
    const candidate = part.trim().replace(/^W\//i, "");
    if (candidate === target) return true;
  }
  return false;
}

function loadCachedFile(webRoot: string, file: string, stat: { mtimeMs: number; size: number }): CachedFile {
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const raw = readFileSync(file);
  const hash = createHash("sha256").update(raw).digest("base64url").slice(0, 16);
  const rawEtag = `"${hash}"`;
  const inside = file.startsWith(webRoot + sep) ? file.slice(webRoot.length + 1) : file;
  const relative = inside.split(sep).join("/");
  const cacheControl = NO_CACHE_FILES.has(relative)
    ? "no-cache"
    : relative.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "public, max-age=3600";

  const variants: CachedVariant[] = [];
  for (const variant of PRECOMPRESSED) {
    const compressedPath = resolveWebFile(webRoot, `/${relative}${variant.suffix}`);
    if (compressedPath !== undefined) {
      variants.push({
        encoding: variant.encoding,
        bytes: readFileSync(compressedPath),
        etag: `"${hash}-${variant.encoding}"`,
      });
    }
  }

  return {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    type,
    cacheControl,
    ...(type.startsWith("text/html") ? { csp: contentSecurityPolicy(raw.toString("utf8")) } : {}),
    raw,
    rawEtag,
    variants,
  };
}

function sendFile(
  reply: FastifyReply,
  webRoot: string,
  cache: Map<string, CachedFile>,
  file: string,
  acceptEncoding: string | string[] | undefined,
  ifNoneMatch: string | string[] | undefined,
): FastifyReply {
  const stat = statSync(file);
  let entry = cache.get(file);
  if (entry === undefined || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
    entry = loadCachedFile(webRoot, file, stat);
    cache.set(file, entry);
  }

  if (entry.csp !== undefined) {
    reply.header("content-security-policy", entry.csp);
  }
  reply.header("cache-control", entry.cacheControl);

  let chosen: CachedVariant | undefined;
  if (entry.variants.length > 0) {
    reply.header("vary", "accept-encoding");
    const accepted = acceptedEncodings(acceptEncoding);
    chosen = entry.variants.find((variant) => accepted.has(variant.encoding));
  }

  const etag = chosen?.etag ?? entry.rawEtag;
  reply.header("etag", etag);

  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return reply.code(304).send();
  }

  reply.type(entry.type);
  if (chosen !== undefined) {
    return reply.header("content-encoding", chosen.encoding).send(chosen.bytes);
  }
  return reply.send(entry.raw);
}

export function webAppAvailable(webDir: string): boolean {
  return existsSync(join(webDir, "index.html"));
}

function sendDynamicText(
  reply: FastifyReply,
  text: string,
  type: string,
  ifNoneMatch: string | string[] | undefined,
  includeCsp: boolean,
): FastifyReply {
  const raw = Buffer.from(text, "utf8");
  const hash = createHash("sha256").update(raw).digest("base64url").slice(0, 16);
  const etag = `"${hash}"`;
  if (includeCsp) {
    reply.header("content-security-policy", contentSecurityPolicy(text));
  }
  reply.header("cache-control", "no-cache");
  reply.header("etag", etag);
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return reply.code(304).send();
  }
  return reply.type(type).send(raw);
}

export async function registerWebApp(app: FastifyInstance, options: WebAppOptions): Promise<void> {
  const { webDir, branding } = options;
  const webRoot = realWebRoot(webDir);
  const indexFile = join(webRoot, "index.html");
  const fileCache = new Map<string, CachedFile>();

  const sendIndex = (
    reply: FastifyReply,
    acceptEncoding: string | string[] | undefined,
    ifNoneMatch: string | string[] | undefined,
  ): FastifyReply => {
    if (branding !== undefined) {
      const html = branding.transformIndexHtml(readFileSync(indexFile, "utf8"));
      return sendDynamicText(reply, html, "text/html; charset=utf-8", ifNoneMatch, true);
    }
    return sendFile(reply, webRoot, fileCache, indexFile, acceptEncoding, ifNoneMatch);
  };

  app.get("/*", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "/";
    if (path === API_BASE || path.startsWith(`${API_BASE}/`) || path === "/ws") {
      const body: ApiError = { code: "not_found", message: "接口不存在" };
      return reply.code(404).send(body);
    }
    if (branding !== undefined && path === "/manifest.webmanifest") {
      return sendDynamicText(
        reply,
        branding.manifestJson(),
        "application/manifest+json; charset=utf-8",
        request.headers["if-none-match"],
        false,
      );
    }
    const file = resolveWebFile(webRoot, path);
    if (file !== undefined) {
      if (branding !== undefined && file === indexFile) {
        return sendIndex(reply, request.headers["accept-encoding"], request.headers["if-none-match"]);
      }
      if (branding !== undefined && path === "/sw.js") {
        const sw = branding.transformServiceWorker(readFileSync(file, "utf8"));
        return sendDynamicText(
          reply,
          sw,
          "text/javascript; charset=utf-8",
          request.headers["if-none-match"],
          false,
        );
      }
      return sendFile(
        reply,
        webRoot,
        fileCache,
        file,
        request.headers["accept-encoding"],
        request.headers["if-none-match"],
      );
    }
    if (extname(path) !== "") {
      return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    }
    if (!existsSync(indexFile)) {
      return reply.code(503).type("text/plain; charset=utf-8").send("Web UI is not built. Run: pnpm build");
    }
    return sendIndex(reply, request.headers["accept-encoding"], request.headers["if-none-match"]);
  });
}
