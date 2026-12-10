import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type DesktopMode = "local" | "remote";

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface DesktopConfig {
  mode?: DesktopMode;
  remoteUrl?: string;
  /** Last port the local server used; reused so the page origin stays stable. */
  localPort?: number;
  bounds?: WindowBounds;
  openAtLogin?: boolean;
  launchMinimized?: boolean;
  notificationsEnabled?: boolean;
  closeToTray?: boolean;
  zoomFactor?: number;
  maximized?: boolean;
  closeHintShown?: boolean;
}

/** The switches shown in the web app's settings when it runs inside the desktop app. */
export type DesktopSettings = Required<Pick<DesktopConfig, "openAtLogin" | "launchMinimized" | "closeToTray" | "notificationsEnabled">>;

const DEFAULT_BOUNDS: WindowBounds = { width: 1120, height: 760 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBounds(value: unknown): WindowBounds | undefined {
  if (!isRecord(value)) return undefined;
  const width = value["width"];
  const height = value["height"];
  if (typeof width !== "number" || !Number.isFinite(width) || width < 360) return undefined;
  if (typeof height !== "number" || !Number.isFinite(height) || height < 420) return undefined;
  const result: WindowBounds = { width: Math.round(width), height: Math.round(height) };
  const x = value["x"];
  const y = value["y"];
  if (typeof x === "number" && Number.isFinite(x)) result.x = Math.round(x);
  if (typeof y === "number" && Number.isFinite(y)) result.y = Math.round(y);
  return result;
}

export function defaultWindowBounds(): WindowBounds {
  return { ...DEFAULT_BOUNDS };
}

export function loadDesktopConfig(filePath: string): DesktopConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return {};
  }
  if (!isRecord(value)) return {};
  const config: DesktopConfig = {};
  const mode = value["mode"];
  if (mode === "local" || mode === "remote") config.mode = mode;
  const remoteUrl = value["remoteUrl"];
  if (typeof remoteUrl === "string") config.remoteUrl = remoteUrl;
  const localPort = value["localPort"];
  if (typeof localPort === "number" && Number.isInteger(localPort) && localPort > 0 && localPort <= 65535) config.localPort = localPort;
  const bounds = readBounds(value["bounds"]);
  if (bounds !== undefined) config.bounds = bounds;
  const openAtLogin = value["openAtLogin"];
  if (typeof openAtLogin === "boolean") config.openAtLogin = openAtLogin;
  const launchMinimized = value["launchMinimized"];
  if (typeof launchMinimized === "boolean") config.launchMinimized = launchMinimized;
  const notificationsEnabled = value["notificationsEnabled"];
  if (typeof notificationsEnabled === "boolean") config.notificationsEnabled = notificationsEnabled;
  const closeToTray = value["closeToTray"];
  if (typeof closeToTray === "boolean") config.closeToTray = closeToTray;
  const zoomFactor = value["zoomFactor"];
  if (typeof zoomFactor === "number" && Number.isFinite(zoomFactor) && zoomFactor >= 0.5 && zoomFactor <= 2) config.zoomFactor = zoomFactor;
  const maximized = value["maximized"];
  if (typeof maximized === "boolean") config.maximized = maximized;
  const closeHintShown = value["closeHintShown"];
  if (typeof closeHintShown === "boolean") config.closeHintShown = closeHintShown;
  return config;
}

export function saveDesktopConfig(filePath: string, config: DesktopConfig): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export function boundsOrDefault(bounds: WindowBounds | undefined): WindowBounds {
  return bounds === undefined ? defaultWindowBounds() : { ...bounds };
}

export interface UrlValidationSuccess {
  valid: true;
  url: string;
  warning?: string;
}

export interface UrlValidationFailure {
  valid: false;
  error: string;
}

export type UrlValidation = UrlValidationSuccess | UrlValidationFailure;

function isLanHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const octets = host.split(".").map((part) => Number(part));
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function validateRemoteUrl(input: string): UrlValidation {
  const trimmed = input.trim();
  if (trimmed === "") return { valid: false, error: "请输入服务器地址" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "服务器地址格式不正确" };
  }
  if (parsed.username !== "" || parsed.password !== "") return { valid: false, error: "地址不能包含账号或密码" };
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { valid: false, error: "请输入 HTTPS 地址" };
  if (parsed.protocol === "http:" && !isLanHostname(parsed.hostname)) {
    return { valid: false, error: "HTTP 仅支持本机或局域网地址" };
  }
  if (parsed.protocol === "http:") {
    return { valid: true, url: parsed.toString().replace(/\/$/, ""), warning: "HTTP 连接未加密，请只在可信的本机或局域网使用" };
  }
  return { valid: true, url: parsed.toString().replace(/\/$/, "") };
}

export function parseLocalLoginUrl(output: string): string | undefined {
  const match = /(?:^|\n)PIBOT_LOCAL_LOGIN_URL=([^\r\n\s]+)/.exec(output);
  return match?.[1];
}
