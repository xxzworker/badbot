import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { type RawData } from "ws";
import type { ClientRequest, ResponseResult, ServerEvent, ServerFrame } from "@pibot/protocol";

/**
 * Black-box harness: spawn the built pibot server, talk to it over HTTP/WS, and
 * keep every temp dir/process observable so a failed test can still clean up.
 */

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const SERVER_ENTRY = join(REPO_ROOT, "packages", "server", "dist", "main.js");
export const SETUP_PASSWORD = "chaos horse battery staple";

/** Blank every provider key so a developer's shell env cannot leak into a test. */
const BLANK_PROVIDER_ENV = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "MOONSHOT_API_KEY",
  "ZAI_API_KEY",
  "MINIMAX_CN_API_KEY",
  "CUSTOM_API_KEY",
  "IMAGE_API_KEY",
  "TRANSCRIBE_API_KEY",
  "SEARCH_API_KEY",
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
] as const;

export interface ServerHandle {
  readonly child: ChildProcess;
  readonly port: number;
  readonly baseUrl: string;
  logs(): string;
  /** SIGTERM then SIGKILL after a grace period. */
  stop(): Promise<void>;
  /** SIGKILL, simulating a hard crash. */
  crash(): Promise<void>;
}

export interface StartServerOptions {
  dataDir: string;
  /** extra env vars, e.g. PIBOT_CHAOS_* markers or BASH_ENV */
  env?: Record<string, string>;
  /** prepended to PATH (used to intercept `sleep` inside a job) */
  pathPrefix?: string;
  healthTimeoutMs?: number;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** Temp data dir under os.tmpdir(); callers must remove it in afterEach. */
export async function makeTempDataDir(label: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `pibot-chaos-${label}-`));
}

export async function removeDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/** Non-empty, trimmed lines of a text file (missing file -> []). */
export function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolvePromise, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = probe.address();
  if (address === null || typeof address === "string") {
    probe.close();
    throw new Error("unable to allocate an ephemeral port");
  }
  await new Promise<void>((resolvePromise, reject) => {
    probe.close((error) => (error === undefined ? resolvePromise() : reject(error)));
  });
  return address.port;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      resolvePromise();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

export async function startServer(options: StartServerOptions): Promise<ServerHandle> {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error(`server build missing at ${SERVER_ENTRY}; run "pnpm build" first`);
  }
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of BLANK_PROVIDER_ENV) env[key] = "";
  env["PIBOT_DATA_DIR"] = options.dataDir;
  env["PIBOT_FAKE_MODEL"] = "1";
  env["PIBOT_HOST"] = "127.0.0.1";
  env["PIBOT_PORT"] = String(port);
  env["PIBOT_WEB_DIR"] = join(options.dataDir, "no-web");
  env["PIBOT_WORKSPACE"] = join(options.dataDir, "workspace");
  if (options.pathPrefix !== undefined) {
    const current = env["PATH"] ?? "";
    env["PATH"] = current === "" ? options.pathPrefix : `${options.pathPrefix}:${current}`;
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    env[key] = value;
  }

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const append = (chunk: Buffer): void => {
    output += chunk.toString();
    if (output.length > 200_000) output = output.slice(output.length - 200_000);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + (options.healthTimeoutMs ?? 30_000);
  let lastError = "server did not answer";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before health check (code ${String(child.exitCode)}):\n${output}`);
    }
    try {
      const response = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(500) });
      if (response.ok) {
        return createHandle(child, port, baseUrl, () => output);
      }
      lastError = `HTTP ${String(response.status)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(100);
  }
  child.kill("SIGKILL");
  await waitForExit(child, 5_000);
  throw new Error(`timed out waiting for ${baseUrl}/healthz (${lastError}):\n${output}`);
}

function createHandle(
  child: ChildProcess,
  port: number,
  baseUrl: string,
  logs: () => string,
): ServerHandle {
  return {
    child,
    port,
    baseUrl,
    logs,
    async stop(): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      await waitForExit(child, 10_000);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitForExit(child, 5_000);
      }
    },
    async crash(): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await waitForExit(child, 5_000);
    },
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/** Poll a probe until it returns a defined value; used instead of fixed sleeps. */
export async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 20_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | undefined;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out after ${String(timeoutMs)}ms waiting for ${label}${lastError === undefined ? "" : `: ${lastError}`}`,
  );
}

export interface ApiToken {
  token: string;
}

/**
 * First run: create the owner from loopback, then mint an API token so every
 * later request (including after a crash/restart) only needs a bearer header.
 */
export async function bootstrapAuth(baseUrl: string): Promise<ApiToken> {
  const setupResponse = await fetch(`${baseUrl}/api/v1/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: SETUP_PASSWORD, displayName: "混沌测试主人" }),
  });
  if (!setupResponse.ok) {
    throw new Error(`auth setup failed: HTTP ${String(setupResponse.status)} ${await setupResponse.text()}`);
  }
  const setupBody: unknown = await setupResponse.json();
  if (!isRecord(setupBody)) throw new Error("auth setup returned a non-object body");
  const csrfToken = stringField(setupBody, "csrfToken");
  if (csrfToken === undefined) throw new Error("auth setup did not return csrfToken");
  const rawCookie = setupResponse.headers.get("set-cookie");
  if (rawCookie === null) throw new Error("auth setup did not set a session cookie");
  const cookie = rawCookie.split(";")[0] ?? "";
  if (cookie === "") throw new Error("auth setup set an empty session cookie");

  const tokenResponse = await fetch(`${baseUrl}/api/v1/me/tokens`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      "x-pibot-csrf": csrfToken,
    },
    body: JSON.stringify({ label: "chaos" }),
  });
  if (!tokenResponse.ok) {
    throw new Error(`token creation failed: HTTP ${String(tokenResponse.status)} ${await tokenResponse.text()}`);
  }
  const tokenBody: unknown = await tokenResponse.json();
  if (!isRecord(tokenBody)) throw new Error("token creation returned a non-object body");
  const token = stringField(tokenBody, "token");
  if (token === undefined) throw new Error("token creation did not return a token");
  return { token };
}

export async function apiFetch(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

export async function apiJson<T>(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await apiFetch(baseUrl, token, path, init);
  if (!response.ok) {
    throw new Error(`API ${path} failed: HTTP ${String(response.status)} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

interface PendingRequest {
  resolve: (result: ResponseResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface EventWaiter {
  match: (event: ServerEvent) => boolean;
  resolve: (event: ServerEvent) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function asServerFrame(value: unknown): ServerFrame | undefined {
  if (!isRecord(value)) return undefined;
  if (value["kind"] === "res" && typeof value["id"] === "string") return value as unknown as ServerFrame;
  if (value["kind"] === "ev" && isRecord(value["event"])) return value as unknown as ServerFrame;
  return undefined;
}

/** Minimal WS client: request/response correlation plus a recorded event log. */
export class ChaosWs {
  private readonly socket: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly waiters: EventWaiter[] = [];
  readonly received: ServerEvent[] = [];
  private closed = false;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data: RawData) => {
      this.handle(data.toString());
    });
    socket.on("error", () => {
      this.failAll(new Error("websocket error"));
    });
    socket.on("close", () => {
      this.closed = true;
      this.failAll(new Error("websocket closed"));
    });
  }

  static connect(baseUrl: string, token: string, timeoutMs = 10_000): Promise<ChaosWs> {
    const url = `${baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`;
    return new Promise<ChaosWs>((resolvePromise, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error("websocket connect timeout"));
      }, timeoutMs);
      socket.once("open", () => {
        clearTimeout(timer);
        resolvePromise(new ChaosWs(socket));
      });
      socket.once("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  request(request: ClientRequest, timeoutMs = 60_000): Promise<ResponseResult> {
    if (this.closed) return Promise.reject(new Error("websocket already closed"));
    const id = `chaos-${String(++this.nextId)}`;
    return new Promise<ResponseResult>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${request.type} timed out after ${String(timeoutMs)}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.socket.send(JSON.stringify({ id, req: request }));
    });
  }

  waitForEvent<T extends ServerEvent["type"]>(
    type: T,
    predicate: (event: Extract<ServerEvent, { type: T }>) => boolean,
    timeoutMs = 20_000,
  ): Promise<Extract<ServerEvent, { type: T }>> {
    const matches = (event: ServerEvent): event is Extract<ServerEvent, { type: T }> =>
      event.type === type && predicate(event as Extract<ServerEvent, { type: T }>);
    const existing = this.received.find(matches);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<Extract<ServerEvent, { type: T }>>((resolvePromise, reject) => {
      const waiter: EventWaiter = {
        match: (event) => matches(event),
        resolve: (event) => {
          resolvePromise(event as Extract<ServerEvent, { type: T }>);
        },
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(`timed out waiting for ${type} event`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.close();
  }

  private handle(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const frame = asServerFrame(parsed);
    if (frame === undefined) return;
    if (frame.kind === "res") {
      const entry = this.pending.get(frame.id);
      if (entry === undefined) return;
      clearTimeout(entry.timer);
      this.pending.delete(frame.id);
      if (frame.ok) entry.resolve(frame.result);
      else entry.reject(new Error(`${frame.error.code}: ${frame.error.message}`));
      return;
    }
    const event = frame.event;
    this.received.push(event);
    for (const waiter of [...this.waiters]) {
      if (!waiter.match(event)) continue;
      clearTimeout(waiter.timer);
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(event);
    }
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.length = 0;
  }
}

export interface ChatHistoryResult {
  messages: import("@pibot/protocol").ChatMessage[];
  tools: import("@pibot/protocol").ToolCallView[];
}

export async function chatHistory(ws: ChaosWs, botId: string): Promise<ChatHistoryResult> {
  const result = await ws.request({ type: "chat.history", botId });
  if (result.type !== "chat.history") throw new Error(`unexpected history result: ${result.type}`);
  return { messages: result.messages, tools: result.tools };
}

/** Kill a detached process group started by a test (job shell / pi bash tool). */
export function killProcessGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}
