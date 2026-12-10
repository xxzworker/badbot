import { resolve } from "node:path";
import {
  DEFAULT_BRAND_DESCRIPTION,
  DEFAULT_BRAND_NAME,
  MIN_PASSWORD_LENGTH,
  type BotId,
} from "@pibot/protocol";
import type { BusyInputMode } from "./contracts.js";
import { isLoopbackAddress } from "./auth.js";

export interface BotConfig {
  id: BotId;
  name: string;
}

export interface BrandConfig {
  name: string;
  shortName: string;
  description: string;
}

/** The bot a fresh data directory starts with; the owner adds more in the UI. */
export const DEFAULT_BOT: BotConfig = { id: "main", name: "管家" };

export const DEFAULT_PORT = 8787;
/** Self-hosted bot: never bind to the public internet by default. */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_DATA_DIR = "./data";
export const DEFAULT_BUSY_MODE: BusyInputMode = "steer";

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  /** Shared secret; when set, the WS handshake must carry ?token= */
  token?: string;
  busyMode: BusyInputMode;
  bots: BotConfig[];
  /** DeepSeek model id, forwarded to core. Default: core's PIBOT_MODEL / deepseek-flash */
  model?: string;
  trustProxy: boolean;
  /**
   * Proxy addresses to trust when trustProxy is on. Empty = loopback only.
   * From PIBOT_TRUST_PROXY="10.0.0.2,172.16.0.0/12" (IPs or CIDRs, e.g. the Docker bridge).
   */
  trustedProxies: string[];
  /** Idle session lifetime in minutes; zero disables pool eviction. */
  sessionIdleMinutes: number;
  /** Auto-compaction budget in tokens (PIBOT_CONTEXT_BUDGET); zero = the model's full window. */
  contextBudgetTokens: number;
  /** Prompt-cache lifetime asked of providers that support it (PIBOT_CACHE_RETENTION). */
  cacheRetention: "short" | "long";
  localLogin: boolean;
  brand?: BrandConfig;
  minPasswordLength?: number;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PIBOT_PORT must be an integer in 1..65535, got "${raw}"`);
  }
  return port;
}

function parseBusyMode(raw: string | undefined): BusyInputMode {
  if (raw === undefined || raw.trim() === "") return DEFAULT_BUSY_MODE;
  if (raw === "steer" || raw === "queue" || raw === "interrupt") return raw;
  throw new Error(`PIBOT_BUSY_MODE must be steer|queue|interrupt, got "${raw}"`);
}

export function parseSessionIdleMinutes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 30;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) {
    throw new Error(`PIBOT_SESSION_IDLE_MINUTES must be a non-negative number, got "${raw}"`);
  }
  return minutes;
}

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 128_000;
/** Smallest useful per-bot budget; 0 is the separate "full model window" value. */
export const MIN_CONTEXT_BUDGET_TOKENS = 32_000;

export function parseContextBudget(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CONTEXT_BUDGET_TOKENS;
  const tokens = Number(raw);
  if (!Number.isInteger(tokens) || tokens < 0 || (tokens > 0 && tokens < MIN_CONTEXT_BUDGET_TOKENS)) {
    throw new Error(`PIBOT_CONTEXT_BUDGET must be 0 or an integer >= 32000, got "${raw}"`);
  }
  return tokens;
}

/**
 * Chat turns are often more than five minutes apart, so the default "long" keeps Anthropic's cache for
 * an hour (writes cost 2x instead of 1.25x) and asks OpenAI for extended retention.
 */
export function parseCacheRetention(raw: string | undefined): "short" | "long" {
  if (raw === undefined || raw.trim() === "") return "long";
  if (raw === "short" || raw === "long") return raw;
  throw new Error(`PIBOT_CACHE_RETENTION must be short|long, got "${raw}"`);
}

/** PIBOT_TRUST_PROXY: unset/"0"/"false" = off; "1"/"true" = loopback proxies; otherwise a comma list of IPs/CIDRs. */
export function parseTrustProxy(raw: string | undefined): { trustProxy: boolean; trustedProxies: string[] } {
  const value = raw?.trim() ?? "";
  if (value === "" || value === "0" || value === "false") return { trustProxy: false, trustedProxies: [] };
  if (value === "1" || value === "true") return { trustProxy: true, trustedProxies: [] };
  const trustedProxies = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  return { trustProxy: trustedProxies.length > 0, trustedProxies };
}

export function parseMinPasswordLength(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return MIN_PASSWORD_LENGTH;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`MIN_PASSWORD_LENGTH must be an integer in 1..128, got "${raw}"`);
  }
  const length = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(length) || length < 1 || length > 128) {
    throw new Error(`MIN_PASSWORD_LENGTH must be an integer in 1..128, got "${raw}"`);
  }
  return length;
}

export function parseBrandConfig(env: NodeJS.ProcessEnv = process.env): BrandConfig {
  const name = env["BRAND_NAME"]?.trim() || DEFAULT_BRAND_NAME;
  const shortName = env["BRAND_SHORT_NAME"]?.trim() || name;
  const description = env["BRAND_DESCRIPTION"]?.trim() || DEFAULT_BRAND_DESCRIPTION;
  return { name, shortName, description };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const token = env["PIBOT_TOKEN"];
  const model = env["PIBOT_MODEL"];
  const host = env["PIBOT_HOST"] ?? DEFAULT_HOST;
  const localLogin = env["PIBOT_LOCAL_LOGIN"] === "1";
  if (localLogin && !isLoopbackAddress(host)) {
    throw new Error("PIBOT_LOCAL_LOGIN=1 只允许绑定回环地址（127.0.0.1、::1 或 localhost）");
  }
  return {
    port: parsePort(env["PIBOT_PORT"]),
    host,
    dataDir: resolve(env["PIBOT_DATA_DIR"] ?? DEFAULT_DATA_DIR),
    busyMode: parseBusyMode(env["PIBOT_BUSY_MODE"]),
    sessionIdleMinutes: parseSessionIdleMinutes(env["PIBOT_SESSION_IDLE_MINUTES"]),
    contextBudgetTokens: parseContextBudget(env["PIBOT_CONTEXT_BUDGET"]),
    cacheRetention: parseCacheRetention(env["PIBOT_CACHE_RETENTION"]),
    localLogin,
    brand: parseBrandConfig(env),
    minPasswordLength: parseMinPasswordLength(env["MIN_PASSWORD_LENGTH"]),
    bots: [DEFAULT_BOT],
    ...parseTrustProxy(env["PIBOT_TRUST_PROXY"]),
    ...(token !== undefined && token !== "" ? { token } : {}),
    ...(model !== undefined && model.trim() !== "" ? { model: model.trim() } : {}),
  };
}
