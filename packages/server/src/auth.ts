import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { isIP } from "node:net";
import { CSRF_HEADER, MIN_PASSWORD_LENGTH, SESSION_COOKIE } from "@pibot/protocol";
import { HttpError } from "./errors.js";

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/** Design re-implemented from the idea in open-duet docs/AUTH.md (Apache-2.0); no code copied. */
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_SALTLEN = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_LIFE_MS = 180 * 24 * 60 * 60 * 1000;
export const SESSION_RENEW_REMAINING_MS = 15 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;
export const API_TOKEN_PREFIX = "pbt_";
export const LOCAL_LOGIN_TTL_MS = 10 * 60 * 1000;

/** One-time bootstrap token used only by the loopback CLI mode. */
export class LocalLoginToken {
  private readonly value: string;
  private readonly expiresAt: number;
  private used = false;

  constructor(now = Date.now()) {
    this.value = randomBytes(32).toString("base64url");
    this.expiresAt = now + LOCAL_LOGIN_TTL_MS;
  }

  get token(): string {
    return this.value;
  }

  consume(candidate: string | undefined, now = Date.now()): boolean {
    if (this.used || now >= this.expiresAt || candidate === undefined || !safeEqual(candidate, this.value)) return false;
    this.used = true;
    return true;
  }
}

const PROXY_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
] as const;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALTLEN);
  const key = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const keyHex = parts[5];
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (saltHex === undefined || keyHex === undefined) return false;
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(keyHex, "hex");
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = await scryptAsync(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function validatePassword(password: string, minLength: number = MIN_PASSWORD_LENGTH): void {
  if (password.length < minLength) {
    throw new HttpError(400, "validation", `密码至少 ${minLength} 个字符`, {
      password: `密码至少 ${minLength} 个字符`,
    });
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hmacSha256Hex(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

/** GitHub `X-Hub-Signature-256: sha256=<hex>` and the same shape for `X-Pibot-Signature`. */
export function hmacSha256Matches(secret: string, body: string, header: string): boolean {
  const trimmed = header.trim();
  const hex = trimmed.toLowerCase().startsWith("sha256=")
    ? trimmed.slice("sha256=".length).trim()
    : trimmed;
  return safeEqual(hex.toLowerCase(), hmacSha256Hex(secret, body).toLowerCase());
}

export function csrfTokenFromSession(sessionToken: string): string {
  return sha256Hex(`csrf${sessionToken}`);
}

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function newApiToken(): { token: string; prefix: string } {
  const token = `${API_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
  return { token, prefix: `${token.slice(0, 8)}…` };
}

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (cookieHeader === undefined || cookieHeader === "") return undefined;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) === name) {
      try {
        return decodeURIComponent(trimmed.slice(eq + 1));
      } catch {
        return trimmed.slice(eq + 1);
      }
    }
  }
  return undefined;
}

export function sessionCookieHeader(token: string, maxAgeSec: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookieHeader(secure: boolean): string {
  return sessionCookieHeader("", 0, secure);
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (addr === undefined || addr === "") return false;
  const host = addr.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (host === "127.0.0.1" || host === "::1" || host === "localhost" || host === "::ffff:127.0.0.1") {
    return true;
  }
  return isIP(host) === 4 && host.startsWith("127.");
}

function headerPresent(headers: Record<string, unknown>, name: string): boolean {
  const value = headers[name];
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === "string" && entry.trim() !== "");
  }
  return false;
}

function headerString(headers: Record<string, unknown>, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

/** Host header -> URL parts, or undefined when it is not a plain host[:port]. */
function parseHost(hostHeader: string, protocol: string): URL | undefined {
  if (/[\s@/\\?#]/.test(hostHeader)) return undefined;
  try {
    return new URL(`${protocol}//${hostHeader}`);
  } catch {
    return undefined;
  }
}

/**
 * Setup is only allowed from a loopback socket with no reverse-proxy headers, addressed by a
 * loopback name. The Host check stops DNS rebinding: a page on evil.example that resolves to
 * 127.0.0.1 reaches the loopback socket, but its requests still say Host: evil.example.
 */
export function setupAllowedHere(input: {
  ip: string;
  remoteAddress?: string;
  headers: Record<string, unknown>;
}): boolean {
  const remote = input.remoteAddress ?? input.ip;
  if (!isLoopbackAddress(remote)) return false;
  for (const name of PROXY_HEADERS) {
    if (headerPresent(input.headers, name)) return false;
  }
  const host = headerString(input.headers, "host");
  const parsed = host === undefined ? undefined : parseHost(host, "http:");
  if (parsed === undefined || !isLoopbackAddress(parsed.hostname)) return false;
  return originAllowed(headerString(input.headers, "origin"), host);
}

function effectivePort(url: URL): string {
  if (url.port !== "") return url.port;
  return url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80";
}

/**
 * A browser request must come from the page this server serves. Hostnames must match; for
 * loopback names the port must match too, since cookies ignore ports and any other local dev
 * server would otherwise ride the owner's session. (Behind a proxy only the hostname is
 * compared: nginx's `Host $host` drops the port.) Requests without Origin are not from a page.
 */
export function originAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (origin === undefined || origin === "") return true;
  if (hostHeader === undefined || hostHeader === "") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parseHost(hostHeader, parsed.protocol);
  if (host === undefined || host.hostname.toLowerCase() !== parsed.hostname.toLowerCase()) return false;
  return !isLoopbackAddress(parsed.hostname) || effectivePort(host) === effectivePort(parsed);
}

export function sessionLabel(userAgent: string | undefined): string {
  if (userAgent === undefined || userAgent.trim() === "") return "未知设备";
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Chrome\//.test(userAgent)
      ? "Chrome"
      : /Firefox\//.test(userAgent)
        ? "Firefox"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "浏览器";
  const os = /Mac OS X|Macintosh/.test(userAgent)
    ? "macOS"
    : /Windows/.test(userAgent)
      ? "Windows"
      : /Android/.test(userAgent)
        ? "Android"
        : /iPhone|iPad/.test(userAgent)
          ? "iOS"
          : /Linux/.test(userAgent)
            ? "Linux"
            : "未知系统";
  return `${browser} · ${os}`;
}

export function readBearer(authorization: string | undefined): string | undefined {
  if (authorization === undefined) return undefined;
  const match = /^Bearer\s+(\S+)/i.exec(authorization.trim());
  return match?.[1];
}

export function requireCsrfHeader(header: string | string[] | undefined, expected: string): void {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string" || !safeEqual(value, expected)) {
    throw new HttpError(403, "csrf", "CSRF 校验失败，请刷新页面后重试");
  }
}

export { CSRF_HEADER };

/**
 * Rate-limit key for an address: IPv6 clients usually own a whole /64, so counting single
 * addresses would hand an attacker billions of fresh attempts.
 */
export function rateLimitKey(ip: string): string {
  const address = ip.toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  if (!address.includes(":")) return address;
  const [head = "", tail = ""] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const groups = address.includes("::")
    ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

const MAX_TRACKED = 10_000;

export class LoginRateLimiter {
  private readonly failures = new Map<string, { count: number; blockedUntil: number }>();

  constructor(
    private readonly maxFailures = 5,
    private readonly blockMs = 15 * 60 * 1000,
  ) {}

  isBlocked(ip: string, now: number): boolean {
    const key = rateLimitKey(ip);
    const rec = this.failures.get(key);
    if (rec === undefined) return false;
    if (rec.blockedUntil === 0) return false;
    if (rec.blockedUntil <= now) {
      this.failures.delete(key);
      return false;
    }
    return true;
  }

  fail(ip: string, now: number): void {
    const key = rateLimitKey(ip);
    // Many distinct sources: drop the ones that are not blocked rather than grow forever.
    if (this.failures.size >= MAX_TRACKED) {
      for (const [entry, rec] of this.failures) {
        if (rec.blockedUntil <= now) this.failures.delete(entry);
      }
    }
    const rec = this.failures.get(key);
    const count = (rec?.count ?? 0) + 1;
    if (count >= this.maxFailures) {
      this.failures.set(key, { count, blockedUntil: now + this.blockMs });
      return;
    }
    this.failures.set(key, { count, blockedUntil: 0 });
  }

  succeed(ip: string): void {
    this.failures.delete(rateLimitKey(ip));
  }
}
