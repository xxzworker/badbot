/**
 * qa-http-auth: one sweep over every HTTP route for login, authorization,
 * argument validation and secret leakage, plus the session / password /
 * CSRF / rate-limit behaviour of the auth endpoints.
 *
 * Task: HTTP-auth coverage.
 * Report: internal QA notes.
 *
 * The harness uses the real SQLite repos, the real MCP manager, push service and
 * Telegram/Feishu channels, so the routes run against the objects main.ts wires.
 * Only the session pool, rooms, wakeups, jobs and ssh are small local doubles;
 * they answer the way the real ones do (404 for an unknown id, never a throw).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import sharp from "sharp";
import {
  API_BASE,
  CSRF_HEADER,
  DEFAULT_PREFERENCES,
  MIN_PASSWORD_LENGTH,
  SESSION_COOKIE,
  type CreateRoomRequest,
  type RoomConfigView,
  type RoomView,
  type UpdateRoomRequest,
  type WakeupView,
} from "@pibot/protocol";
import {
  ApiTokensRepo,
  AuthSessionsRepo,
  BotsRepo,
  HostsRepo,
  MCP_SETTINGS_KEY,
  MemoriesRepo,
  OwnerRepo,
  SearchIndex,
  SettingsRepo,
  UsageRepo,
  createMcpManager,
  migrate,
  openDb,
  parseStoredMcpServers,
  secretsPath,
} from "@pibot/core";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { HelperScreens } from "./helper-screens.js";
import { createFeishuChannel } from "./channels/feishu.js";
import { createTelegramChannel } from "./channels/telegram.js";
import { HttpError } from "./errors.js";
import { PushService } from "./push.js";
import { FileSecretsStore } from "./secrets.js";
import { registerHttpRoutes, type HttpDeps } from "./routes.js";
import { requestLogFields } from "./server.js";
import {
  LOCAL_LOGIN_TTL_MS,
  LocalLoginToken,
  SESSION_MAX_LIFE_MS,
  SESSION_RENEW_REMAINING_MS,
  SESSION_TOUCH_INTERVAL_MS,
  SESSION_TTL_MS,
  csrfTokenFromSession,
  hashPassword,
  hmacSha256Hex,
  sha256Hex,
} from "./auth.js";
import { totpCode } from "./totp.js";
import type {
  AppStoreLike,
  BotRuntimeLike,
  McpHostLike,
  RoomHostLike,
  SessionPoolLike,
  WakeupService,
} from "./contracts.js";

const NOW = 1_760_000_000_000;
const PASSWORD = "correcthorse";
const SESSION_TOKEN = "qa-session-token";
const API_TOKEN = "pbt_qa0123456789";

/** A fake key of every kind, none of which may ever appear in a response or a log line. */
const FAKE = {
  providerKey: "qa-fake-openai-key-9f8e7d6c5b4a",
  envKey: "qa-fake-env-key-1a2b3c4d5e6f",
  telegram: "7000000000:qa-fake-telegram-token-abcdef",
  feishuApp: "qa-fake-feishu-app-secret-abcdef",
  feishuVerify: "qa-fake-feishu-verify-token-abcdef",
  mcpEnv: "qa-fake-mcp-env-secret-abcdef",
  site: "qa-fake-site-secret-abcdef",
  hook: "qa-fake-hook-token-abcdef",
} as const;

class FakePool implements SessionPoolLike {
  get(_botId: string): BotRuntimeLike | undefined {
    return undefined;
  }
  async getOrCreate(_botId: string): Promise<BotRuntimeLike> {
    // The real pool builds a pi session; this harness has no model, so a route that
    // needs a fresh session answers 503 instead of pretending it has one.
    throw new HttpError(503, "unavailable", "no session pool in this test");
  }
  subscribe(_listener: (botId: string, event: never) => void): () => void {
    return () => undefined;
  }
  async dispose(_botId: string): Promise<void> {}
  async disposeAll(): Promise<void> {}
}

class FakeRooms implements RoomHostLike {
  private readonly configs = new Map<string, RoomConfigView>();
  listConfigs(): RoomConfigView[] {
    return [...this.configs.values()];
  }
  listViews(): RoomView[] {
    return [];
  }
  view(id: string): RoomView | undefined {
    const config = this.configs.get(id);
    if (config === undefined) return undefined;
    return {
      id: config.id,
      name: config.name,
      memberIds: config.memberIds,
      adminId: config.adminId,
      speakingBotIds: [],
      queue: [],
      paused: false,
    };
  }
  replyTarget(_roomId: string, _botId: string): string | undefined {
    return undefined;
  }
  history(_roomId: string): { messages: never[]; tools: never[]; hasMore: boolean } {
    return { messages: [], tools: [], hasMore: false };
  }
  async post(_input: unknown): Promise<void> {}
  async followUp(_roomId: string, _botId: string, _text: string): Promise<void> {}
  postFromBot(_roomId: string, _botId: string, _text: string): void {}
  async abort(_roomId: string): Promise<void> {}
  create(input: CreateRoomRequest): RoomConfigView {
    const config: RoomConfigView = {
      id: input.id,
      name: input.name,
      avatar: null,
      topic: "",
      memberIds: input.memberIds,
      adminId: input.adminId,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.configs.set(config.id, config);
    return config;
  }
  update(id: string, patch: UpdateRoomRequest): RoomConfigView {
    const config = this.configs.get(id);
    if (config === undefined) throw new HttpError(404, "not_found", "未找到该群聊");
    const next: RoomConfigView = {
      ...config,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.memberIds !== undefined ? { memberIds: patch.memberIds } : {}),
      ...(patch.adminId !== undefined ? { adminId: patch.adminId } : {}),
    };
    this.configs.set(id, next);
    return next;
  }
  async delete(id: string): Promise<void> {
    if (!this.configs.delete(id)) throw new HttpError(404, "not_found", "未找到该群聊");
  }
  async reset(id: string): Promise<void> {
    if (!this.configs.has(id)) throw new HttpError(404, "not_found", "未找到该群聊");
  }
  assertBotDeletable(_botId: string): void {}
  async removeBot(_botId: string): Promise<void> {}
  async restore(): Promise<void> {}
  stop(): void {}
}

class FakeWakeups implements WakeupService {
  private readonly rows = new Map<string, WakeupView>();
  async list(botId: string): Promise<WakeupView[]> {
    return [...this.rows.values()].filter((row) => row.botId === botId);
  }
  async cancel(_botId: string, wakeupId: string): Promise<boolean> {
    return this.rows.delete(wakeupId);
  }
  async create(botId: string, input: { note: string }): Promise<WakeupView> {
    const view: WakeupView = {
      id: randomUUID(),
      botId,
      note: input.note,
      at: NOW,
      createdAt: NOW,
    };
    this.rows.set(view.id, view);
    return view;
  }
  async update(_botId: string, wakeupId: string, input: { note?: string }): Promise<WakeupView | undefined> {
    const row = this.rows.get(wakeupId);
    if (row === undefined) return undefined;
    const next: WakeupView = { ...row, ...(input.note !== undefined ? { note: input.note } : {}) };
    this.rows.set(wakeupId, next);
    return next;
  }
  async test(_botId: string, wakeupId: string): Promise<WakeupView> {
    const row = this.rows.get(wakeupId);
    if (row === undefined) throw new HttpError(404, "not_found", "没有这条定时任务");
    return row;
  }
}

interface Creds {
  cookie: string;
  csrf: string;
  token: string;
}

interface Harness {
  app: FastifyInstance;
  store: AppStoreLike;
  secrets: FileSecretsStore;
  dataDir: string;
  clock: { t: number };
  routes: Array<{ method: string; path: string }>;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

async function start(
  options: { env?: NodeJS.ProcessEnv; trustProxy?: boolean; localLogin?: LocalLoginToken } = {},
): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-qa-http-auth-"));
  const db: DatabaseSync = openDb(":memory:");
  migrate(db);
  const clock = { t: NOW };
  const now = (): number => clock.t;
  const store: AppStoreLike = {
    owner: new OwnerRepo(db),
    sessions: new AuthSessionsRepo(db),
    tokens: new ApiTokensRepo(db),
    bots: new BotsRepo(db),
    settings: new SettingsRepo(db),
    usage: new UsageRepo(db),
    memories: new MemoriesRepo(db),
    hosts: new HostsRepo(db),
    search: new SearchIndex(db),
  };
  store.bots.seedDefault?.(NOW, "deepseek/deepseek-flash");
  if (store.bots.get("main") === undefined) throw new Error("the default bot was not seeded");
  const secrets = new FileSecretsStore(secretsPath(dataDir), options.env ?? {});
  const fetchFn: typeof fetch = async () =>
    new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  const mcp: McpHostLike = createMcpManager({
    cwd: dataDir,
    load: () => parseStoredMcpServers(store.settings.get(MCP_SETTINGS_KEY)),
    save: (servers) => store.settings.set(MCP_SETTINGS_KEY, servers),
    getEnv: (name) => secrets.getMcpEnv(name),
    setEnv: (name, values) => secrets.setMcpEnv(name, values),
    deleteEnv: (name) => secrets.deleteMcpEnv(name),
    approvalGate: { ensureAlways: async () => undefined },
  });
  const deps: HttpDeps = {
    store,
    secrets,
    dataDir,
    pool: new FakePool(),
    readHistory: () => ({ messages: [], tools: [], hasMore: false }),
    listModels: () => [],
    fetchFn,
    now,
    broadcast: () => undefined,
    pendingRestart: new Set<string>(),
    defaultModel: "deepseek/deepseek-flash",
    trustProxy: options.trustProxy === true,
    ...(options.localLogin !== undefined ? { localLogin: options.localLogin } : {}),
    rooms: new FakeRooms(),
    wakeups: new FakeWakeups(),
    mcp,
    helperScreens: new HelperScreens(),
    pushService: new PushService({ settings: store.settings, secrets, now }),
    telegram: createTelegramChannel({
      secrets,
      settings: store.settings,
      fetchFn,
      dataDir,
      now,
      sendInbound: async () => ({ ok: true }),
      resolveApproval: () => false,
    }),
    feishu: createFeishuChannel({
      secrets,
      settings: store.settings,
      fetchFn,
      dataDir,
      now,
      sendInbound: async () => ({ ok: true }),
    }),
  };
  const app = Fastify({ trustProxy: options.trustProxy === true });
  const routes: Array<{ method: string; path: string }> = [];
  app.addHook("onRoute", (route) => {
    for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
      if (method === "HEAD" || method === "OPTIONS") continue;
      routes.push({ method, path: route.path });
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send(error.toBody());
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  await registerHttpRoutes(app, deps);
  await app.ready();
  const harness: Harness = {
    app,
    store,
    secrets,
    dataDir,
    clock,
    routes,
    close: async (): Promise<void> => {
      await app.close();
      db.close();
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.close();
    rmSync(harness.dataDir, { recursive: true, force: true });
  }
});

async function signIn(harness: Harness): Promise<Creds> {
  harness.store.owner.create({
    passwordHash: await hashPassword(PASSWORD),
    displayName: "老陈",
    preferencesJson: JSON.stringify(DEFAULT_PREFERENCES),
    createdAt: NOW,
  });
  harness.store.sessions.create({
    id: "s1",
    tokenHash: sha256Hex(SESSION_TOKEN),
    label: "Chrome · macOS",
    createdAt: NOW,
    lastSeenAt: NOW,
    expiresAt: NOW + SESSION_TTL_MS,
  });
  harness.store.tokens.create({
    id: "t1",
    tokenHash: sha256Hex(API_TOKEN),
    label: "qa",
    prefix: "pbt_qa01…",
    createdAt: NOW,
  });
  return {
    cookie: `${SESSION_COOKIE}=${SESSION_TOKEN}`,
    csrf: csrfTokenFromSession(SESSION_TOKEN),
    token: API_TOKEN,
  };
}

type Auth = "none" | "session" | "token";

interface Call {
  method: string;
  /** path below /api/v1 */
  path: string;
  body?: Record<string, unknown>;
  auth?: Auth;
  headers?: Record<string, string>;
  query?: string;
}

async function call(harness: Harness, creds: Creds | undefined, request: Call) {
  const method = request.method.toUpperCase();
  const headers: Record<string, string> = { ...(request.headers ?? {}) };
  const auth = request.auth ?? "session";
  if (auth === "session" && creds !== undefined) {
    headers["cookie"] = creds.cookie;
    if (method !== "GET" && method !== "HEAD") headers[CSRF_HEADER] = creds.csrf;
  }
  if (auth === "token" && creds !== undefined) headers["authorization"] = `Bearer ${creds.token}`;
  const withBody = request.body !== undefined && method !== "GET" && method !== "HEAD";
  const query = request.query === undefined ? "" : `?${request.query}`;
  return harness.app.inject({
    method: method as "GET",
    url: `${API_BASE}${request.path}${query}`,
    headers,
    ...(withBody ? { payload: request.body } : {}),
  });
}

/** Route values for the `:param` segments; the guard answers before any lookup. */
const PARAMS: Record<string, string> = { id: "main", botId: "main", name: "github", file: "a.png", wakeupId: "w1" };

function concrete(path: string): string {
  return path.replace(/:([A-Za-z]+)/g, (_all, name: string) => PARAMS[name] ?? "x");
}

/** "METHOD /path" (below the API prefix) -> who may call it, see the report table. */
const GUARD: Record<string, "session" | "public" | "webhook"> = {
  // ---- public: the login page itself, and webhooks that authenticate on their own body/token
  "GET /branding": "public",
  "GET /branding/:file": "public",
  "GET /local-login": "public",
  "GET /auth/state": "public",
  "POST /auth/setup": "public",
  "POST /auth/login": "public",
  "POST /auth/logout": "public",
  "GET /auth/totp": "session",
  "POST /auth/totp/enroll": "session",
  "POST /auth/totp/enable": "session",
  "POST /auth/totp/disable": "session",
  "POST /hooks/:botId": "webhook",
  // ---- auth / me
  "POST /auth/password": "session",
  "GET /me": "session",
  "PATCH /me": "session",
  "GET /me/sessions": "session",
  "DELETE /me/sessions/:id": "session",
  "GET /me/tokens": "session",
  "POST /me/tokens": "session",
  "DELETE /me/tokens/:id": "session",
  "GET /me/usage": "session",
  // ---- settings / models / providers
  "GET /settings": "session",
  "PUT /settings/providers/:id": "session",
  "POST /settings/providers/:id/test": "session",
  "POST /settings/backup": "session",
  "PUT /settings/backup": "session",
  "PUT /settings/security": "session",
  "DELETE /settings/secrets/:name": "session",
  "GET /settings/timezone": "session",
  "PUT /settings/timezone": "session",
  "GET /settings/models": "session",
  "PUT /settings/models": "session",
  "GET /models": "session",
  // ---- bots
  "GET /bots": "session",
  "POST /bots": "session",
  "PATCH /bots/:id": "session",
  "DELETE /bots/:id": "session",
  "POST /bots/:id/reset": "session",
  "GET /bots/:id/export": "session",
  "GET /bots/:id/jobs": "session",
  "GET /jobs/:id/log": "session",
  "GET /bots/:id/library": "session",
  "GET /bots/:id/hook": "session",
  "POST /bots/:id/hook": "session",
  "DELETE /bots/:id/hook": "session",
  "GET /bots/:id/wakeups": "session",
  "POST /bots/:id/wakeups": "session",
  "PATCH /bots/:id/wakeups/:wakeupId": "session",
  "POST /bots/:id/wakeups/:wakeupId/test": "session",
  "DELETE /bots/:id/wakeups/:wakeupId": "session",
  // ---- media / transcribe / search / memories / skills
  "POST /media": "session",
  "GET /media/:file": "session",
  "GET /subagents/:id/screen": "session",
  "POST /transcribe": "session",
  "GET /search": "session",
  "GET /memories": "session",
  "POST /memories": "session",
  "POST /memories/batch": "session",
  "PATCH /memories/:id": "session",
  "DELETE /memories/:id": "session",
  "GET /memories/:id/body": "session",
  "PUT /memories/:id/body": "session",
  "GET /skills": "session",
  "GET /skills/:name": "session",
  "DELETE /skills/:name": "session",
  // ---- rooms / mcp / hosts
  "GET /rooms": "session",
  "POST /rooms": "session",
  "PATCH /rooms/:id": "session",
  "DELETE /rooms/:id": "session",
  "POST /rooms/:id/reset": "session",
  "GET /mcp/servers": "session",
  "GET /mcp/presets": "session",
  "POST /mcp/servers": "session",
  "PUT /mcp/servers/:name": "session",
  "DELETE /mcp/servers/:name": "session",
  "POST /mcp/servers/:name/restart": "session",
  // ---- push / channels
  "GET /push/config": "session",
  "GET /push/subscriptions": "session",
  "POST /push/subscriptions": "session",
  "DELETE /push/subscriptions": "session",
  "DELETE /push/subscriptions/:id": "session",
  "POST /push/test": "session",
  "GET /channels/telegram": "session",
  "PUT /channels/telegram": "session",
  "GET /channels/feishu": "session",
  "PUT /channels/feishu": "session",
};

function classify(routes: Array<{ method: string; path: string }>): string[] {
  const unknown: string[] = [];
  for (const route of routes) {
    const key = `${route.method} ${route.path.slice(`${API_BASE}`.length)}`;
    if (GUARD[key] === undefined) unknown.push(key);
  }
  return unknown;
}

describe("route inventory", () => {
  it("has a guard classification for every route the server registers", async () => {
    const harness = await start();
    expect(harness.routes.length).toBeGreaterThan(60);
    // A new route must be classified here before its guard is trusted.
    expect(classify(harness.routes)).toEqual([]);
    const registered = new Set(harness.routes.map((route) => `${route.method} ${route.path.slice(`${API_BASE}`.length)}`));
    for (const key of Object.keys(GUARD)) expect(registered.has(key), `stale classification ${key}`).toBe(true);
  });
});

describe("login guard", () => {
  it("refuses every session route without a credential", async () => {
    const harness = await start();
    const failures: string[] = [];
    for (const [key, guard] of Object.entries(GUARD)) {
      if (guard !== "session") continue;
      const [method = "GET", path = "/"] = key.split(" ");
      const response = await call(harness, undefined, { method, path: concrete(path), auth: "none" });
      if (response.statusCode !== 401) failures.push(`${key} -> ${String(response.statusCode)}`);
    }
    expect(failures).toEqual([]);
  });

  it("refuses a wrong, expired or empty credential", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const wrong = await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=nope` }, { method: "GET", path: "/me" });
    expect(wrong.statusCode).toBe(401);
    const empty = await call(harness, undefined, {
      method: "GET",
      path: "/me",
      headers: { authorization: "Bearer " },
    });
    expect(empty.statusCode).toBe(401);
    const garbage = await call(harness, undefined, {
      method: "GET",
      path: "/me",
      headers: { authorization: "Basic Zm9vOmJhcg==" },
    });
    expect(garbage.statusCode).toBe(401);
    const good = await call(harness, creds, { method: "GET", path: "/me" });
    expect(good.statusCode).toBe(200);
  });

  it("keeps the login page public and answers it without a session", async () => {
    const harness = await start();
    const state = await call(harness, undefined, { method: "GET", path: "/auth/state", auth: "none" });
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ setupRequired: true, signedIn: false });
    const localLogin = await call(harness, undefined, {
      method: "GET",
      path: "/local-login",
      query: "token=guess",
      auth: "none",
    });
    expect(localLogin.statusCode).toBe(410);
  });

  it("asks for a webhook token instead of a session", async () => {
    const harness = await start();
    const anonymous = await call(harness, undefined, {
      method: "POST",
      path: "/hooks/main",
      body: { text: "hi" },
      auth: "none",
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ code: "unauthorized" });
  });

  it("only lets the server's own browser finish setup", async () => {
    const harness = await start();
    const remote = await harness.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      payload: { password: "a-first-password" },
      remoteAddress: "198.51.100.7",
      headers: { host: "198.51.100.7:8787" },
    });
    expect(remote.statusCode).toBe(403);
    const done = await harness.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      payload: { password: "a-first-password" },
    });
    expect(done.statusCode).toBe(200);
    const again = await harness.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      payload: { password: "a-first-password" },
    });
    expect(again.statusCode).toBe(409);
  });
});

describe("argument handling", () => {
  it("never answers a guarded route with 500 when the body is missing", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const failures: string[] = [];
    for (const [key, guard] of Object.entries(GUARD)) {
      if (guard !== "session" || key === "POST /auth/logout") continue;
      const [method = "GET", path = "/"] = key.split(" ");
      const writes = method === "POST" || method === "PUT" || method === "PATCH";
      const response = await call(harness, creds, {
        method,
        path: concrete(path),
        ...(writes ? { body: {} } : {}),
      });
      // 500 means "our bug"; every route must say 4xx (or work) for junk input.
      if (response.statusCode === 500) failures.push(`${key} -> 500 ${response.body}`);
      if (response.statusCode === 401) failures.push(`${key} -> 401 (session should be valid)`);
    }
    expect(failures).toEqual([]);
  });

  it("answers a wrong argument type with 400", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    // [method, path, body, expected status] - 400 unless the argument names a thing that does not exist.
    const cases: Array<[string, string, Record<string, unknown>, number?]> = [
      ["PATCH", "/me", { displayName: 7 }],
      ["PATCH", "/me", { avatar: 7 }],
      ["PATCH", "/me", { preferences: "dark" }],
      ["PATCH", "/me", { preferences: { theme: "purple" } }],
      ["POST", "/me/tokens", { label: "" }],
      ["POST", "/bots", { id: "Bad Id", name: "x" }],
      ["POST", "/bots", { id: "ok", name: 42 }],
      ["PATCH", "/bots/main", { name: "" }],
      ["PATCH", "/bots/main", { capabilities: { web: "yes" } }],
      ["PATCH", "/bots/main", { capabilities: { teleport: true } }],
      ["PATCH", "/bots/main", { contextBudgetTokens: "lots" }],
      ["PATCH", "/bots/main", { quietHours: { start: "9:00", end: "10:00" } }],
      ["POST", "/memories", { scope: "user", text: 5 }],
      ["POST", "/memories", { scope: "galaxy", text: "hi" }],
      ["PATCH", "/memories/nope", { text: 5 }],
      ["POST", "/memories/batch", { scope: "user", remove: "all", add: [] }],
      ["POST", "/memories/batch", { scope: "user", remove: [], add: [5] }],
      ["POST", "/memories/batch", { scope: "user", remove: [], add: ["  "] }],
      ["PUT", "/settings/security", { approvalMode: "yolo" }],
      ["PUT", "/settings/security", { dangerousCommands: "rm -rf /" }],
      ["PUT", "/settings/security", { approvalTimeoutSec: "soon" }],
      ["PUT", "/settings/security", { unattendedDailyRuns: 0 }],
      ["PUT", "/settings/models", { thinkingLevel: "insane" }],
      ["PUT", "/settings/models", { defaultModel: 5 }],
      ["PUT", "/settings/models", { enabledModels: { nope: [] } }],
      ["PUT", "/settings/timezone", { timezone: "Mars/Olympus" }],
      ["PUT", "/settings/backup", { daily: "yes" }],
      ["PUT", "/settings/providers/openai", { apiKey: 5 }],
      // An unknown provider is a missing thing, not a malformed body.
      ["PUT", "/settings/providers/nope", { apiKey: "k" }, 404],
      ["PUT", "/channels/telegram", { enabled: "yes" }],
      ["PUT", "/channels/telegram", { pairing: "maybe" }],
      ["PUT", "/channels/feishu", { appSecret: 5 }],
      ["POST", "/rooms", { id: "Bad Room", name: "x" }],
      ["POST", "/bots/main/wakeups", { note: 5 }],
      ["POST", "/bots/main/wakeups", { note: "" }],
      ["PATCH", "/bots/main/wakeups/w1", {}],
      ["POST", "/mcp/servers", { name: "Bad Name" }],
      ["POST", "/push/subscriptions", {}],
    ];
    const failures: string[] = [];
    for (const [method, path, body, expected] of cases) {
      const response = await call(harness, creds, { method, path, ...(body !== undefined ? { body } : {}) });
      if (response.statusCode !== (expected ?? 400)) {
        failures.push(`${method} ${path} -> ${String(response.statusCode)} ${response.body}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("rejects out-of-range numbers instead of clamping them", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    for (const days of ["0", "366", "-1", "abc", "1.5"]) {
      const response = await call(harness, creds, { method: "GET", path: "/me/usage", query: `days=${days}` });
      expect(response.statusCode, `days=${days}`).toBe(400);
    }
    const ok = await call(harness, creds, { method: "GET", path: "/me/usage", query: "days=7" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ days: 7 });
  });

  it("serves a media range or refuses it, and never inlines a document", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    mkdirSync(join(harness.dataDir, "media"), { recursive: true });
    writeFileSync(join(harness.dataDir, "media", "pic.png"), Buffer.from("0123456789"));
    writeFileSync(join(harness.dataDir, "media", "doc.pdf"), Buffer.from("%PDF-1.4"));
    const whole = await call(harness, creds, { method: "GET", path: "/media/pic.png" });
    expect(whole.statusCode).toBe(200);
    expect(whole.headers["content-disposition"]).toBe("inline");
    expect(whole.headers["x-content-type-options"]).toBe("nosniff");
    const part = await call(harness, creds, {
      method: "GET",
      path: "/media/pic.png",
      headers: { range: "bytes=2-4" },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 2-4/10");
    expect(part.body).toBe("234");
    for (const range of ["bytes=9-2", "bytes=abc", "bytes=", "bytes=20-30", "items=0-1"]) {
      const bad = await call(harness, creds, { method: "GET", path: "/media/pic.png", headers: { range } });
      expect(bad.statusCode, range).toBe(416);
    }
    const doc = await call(harness, creds, { method: "GET", path: "/media/doc.pdf" });
    expect(doc.headers["content-disposition"]).toBe("attachment");
  });

  it("serves a small WebP of a picture when asked for its thumbnail, and the picture itself when it has none", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const media = join(harness.dataDir, "media");
    mkdirSync(media, { recursive: true });
    const wide = await sharp({ create: { width: 2560, height: 1440, channels: 3, background: "#c33" } }).png().toBuffer();
    writeFileSync(join(media, "wide.png"), wide);
    writeFileSync(join(media, "broken.png"), Buffer.from("not a picture"));
    const thumb = await call(harness, creds, { method: "GET", path: "/media/wide.png", query: "thumb" });
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers["content-type"]).toBe("image/webp");
    expect(await sharp(thumb.rawPayload).metadata()).toMatchObject({ format: "webp", width: 1024, height: 576 });
    expect(existsSync(join(harness.dataDir, "thumbs", "wide.png.webp"))).toBe(true);
    const again = await call(harness, creds, { method: "GET", path: "/media/wide.png", query: "thumb" });
    expect(again.rawPayload.equals(thumb.rawPayload)).toBe(true);
    const original = await call(harness, creds, { method: "GET", path: "/media/wide.png" });
    expect(original.rawPayload.equals(wide)).toBe(true);
    const broken = await call(harness, creds, { method: "GET", path: "/media/broken.png", query: "thumb" });
    expect(broken.statusCode).toBe(200);
    expect(broken.body).toBe("not a picture");
  });

  it("refuses a media file name that climbs out of the media directory", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    for (const file of ["..%2F..%2Fsecrets.json", "..%5C..%5Cpibot.db", "."]) {
      const response = await call(harness, creds, { method: "GET", path: `/media/${file}` });
      expect([400, 404], `media/${file} -> ${String(response.statusCode)}`).toContain(response.statusCode);
    }
  });
});

describe("secret hygiene", () => {
  it("never returns a stored or environment secret from any endpoint", async () => {
    const harness = await start({ env: { DEEPSEEK_API_KEY: FAKE.envKey } });
    const creds = await signIn(harness);
    harness.secrets.setApiKey("openai", FAKE.providerKey);
    harness.secrets.setApiKey("custom", FAKE.providerKey);
    harness.store.settings.set("provider:custom", { baseUrl: "https://llm.example/v1" });
    harness.secrets.setTelegramToken(FAKE.telegram);
    harness.secrets.setFeishu({ appSecret: FAKE.feishuApp, verificationToken: FAKE.feishuVerify });
    harness.secrets.setMcpEnv("github", { GITHUB_TOKEN: FAKE.mcpEnv });
    harness.secrets.setSecret("MY_SITE", FAKE.site);
    harness.secrets.setHookToken("main", FAKE.hook);

    const mcpCreated = await call(harness, creds, {
      method: "POST",
      path: "/mcp/servers",
      body: { name: "github", command: "npx", args: ["-y", "server-github"], enabled: false, env: { GITHUB_TOKEN: FAKE.mcpEnv } },
    });
    expect(mcpCreated.statusCode).toBe(201);
    const hookRotated = await call(harness, creds, { method: "POST", path: "/bots/main/hook", body: {} });
    expect(hookRotated.statusCode).toBe(200);
    // The rotation answer is the only place a raw token is ever shown, and it is a fresh one.
    expect(hookRotated.body).not.toContain(FAKE.hook);

    const responses = [
      mcpCreated,
      hookRotated,
      await call(harness, creds, { method: "GET", path: "/settings" }),
      await call(harness, creds, { method: "GET", path: "/settings/models" }),
      await call(harness, creds, { method: "GET", path: "/models" }),
      await call(harness, creds, { method: "GET", path: "/me" }),
      await call(harness, creds, { method: "GET", path: "/bots" }),
      await call(harness, creds, { method: "GET", path: "/mcp/servers" }),
      await call(harness, creds, { method: "GET", path: "/channels/telegram" }),
      await call(harness, creds, { method: "GET", path: "/channels/feishu" }),
      await call(harness, creds, { method: "GET", path: "/bots/main/hook" }),
      await call(harness, creds, { method: "GET", path: "/push/config" }),
      await call(harness, creds, { method: "GET", path: "/me/sessions" }),
      await call(harness, creds, { method: "GET", path: "/me/tokens" }),
      // error paths: a rejected body must not echo what it was given
      await call(harness, creds, { method: "PUT", path: "/settings/providers/openai", body: { apiKey: 7 } }),
      await call(harness, creds, { method: "PUT", path: "/channels/telegram", body: { enabled: "yes", token: FAKE.telegram } }),
      await call(harness, creds, { method: "PUT", path: "/channels/feishu", body: { appSecret: 7, appId: "cli_x" } }),
      await call(harness, creds, { method: "POST", path: "/mcp/servers", body: { name: "x", enabled: "yes", env: { K: FAKE.mcpEnv } } }),
      await call(harness, creds, { method: "POST", path: "/settings/providers/custom/test", body: { apiKey: FAKE.providerKey } }),
      await call(harness, creds, { method: "GET", path: "/media/..%2F..%2Fsecrets.json" }),
      await call(harness, undefined, { method: "POST", path: "/hooks/main", body: { text: "hi" }, auth: "none" }),
      await call(harness, undefined, {
        method: "POST",
        path: "/hooks/main",
        body: { text: "hi" },
        auth: "none",
        query: `token=${FAKE.hook}x`,
      }),
    ];

    const leaked: string[] = [];
    for (const response of responses) {
      const text = `${response.body} ${JSON.stringify(response.headers)}`;
      for (const [name, value] of Object.entries(FAKE)) {
        if (text.includes(value)) leaked.push(`${name} in ${String(response.statusCode)} ${response.body.slice(0, 120)}`);
      }
    }
    expect(leaked).toEqual([]);
    // sanity: the key really is configured, otherwise this test proves nothing
    expect((await call(harness, creds, { method: "GET", path: "/settings" })).body).toContain("apiKeyHint");
  });

  it("keeps secrets.json unreadable by anyone else", async () => {
    const harness = await start();
    await signIn(harness);
    harness.secrets.setApiKey("openai", FAKE.providerKey);
    const mode = statSync(secretsPath(harness.dataDir)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(readFileSync(secretsPath(harness.dataDir), "utf8")).toContain(FAKE.providerKey);
  });

  it("masks every credential query parameter in the access log", async () => {
    const harness = await start();
    const credential = "qa-secret-value-0123456789";
    for (const [key] of Object.entries(GUARD)) {
      const [, path = "/"] = key.split(" ");
      for (const name of ["token", "api_key", "key", "secret"]) {
        const fields = requestLogFields({
          method: "GET",
          url: `${API_BASE}${concrete(path)}?${name}=${credential}&x=1`,
          ip: "127.0.0.1",
        });
        expect(JSON.stringify(fields), `${name} on ${path}`).not.toContain(credential);
      }
    }
    // A credential passed where the log does not expect one is not masked; keep the list of
    // routes that read ?token= in sync with this (hook delivery and the WebSocket handshake).
    expect(requestLogFields({ method: "GET", url: "/ws?token=abc", ip: "1.2.3.4" }).url).toBe("/ws?token=***");
    expect(requestLogFields({ method: "POST", url: "/api/v1/hooks/main?token=abc" }).url).toBe(
      "/api/v1/hooks/main?token=***",
    );
  });
});

describe("sessions and passwords", () => {
  it("enrolls, confirms, gates login and revokes other browser sessions", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    harness.store.sessions.create({
      id: "s2",
      tokenHash: sha256Hex("s2-token"),
      label: "Edge · Windows",
      createdAt: NOW,
      lastSeenAt: NOW,
      expiresAt: NOW + SESSION_TTL_MS,
    });
    const enrollment = await call(harness, creds, {
      method: "POST",
      path: "/auth/totp/enroll",
      body: { currentPassword: PASSWORD },
    });
    expect(enrollment.statusCode).toBe(200);
    const enrollmentBody = enrollment.json() as { secret: string; uri: string; qrSvg: string };
    expect(enrollmentBody.uri).toContain("otpauth://totp/");
    expect(enrollmentBody.qrSvg).toContain("<svg");
    const step = Math.floor(NOW / 1000 / 30);
    const enabled = await call(harness, creds, {
      method: "POST",
      path: "/auth/totp/enable",
      body: { currentPassword: PASSWORD, code: totpCode(enrollmentBody.secret, step) },
    });
    expect(enabled.statusCode).toBe(204);
    expect((await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=s2-token` }, { method: "GET", path: "/me" })).statusCode).toBe(401);
    const required = await call(harness, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: PASSWORD },
      auth: "none",
    });
    expect(required.statusCode).toBe(401);
    expect(required.json()).toMatchObject({ code: "totp_required" });
    harness.clock.t += 30 * 1000;
    const login = await call(harness, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: PASSWORD, code: totpCode(enrollmentBody.secret, step + 1) },
      auth: "none",
    });
    expect(login.statusCode).toBe(200);
  });

  it("counts wrong TOTP codes despite missing-code requests and disables with password plus code", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const secret = "JBSWY3DPEHPK3PXP";
    harness.store.owner.setTotp(secret, null);
    const wrong = async () => call(harness, undefined, {
        method: "POST",
        path: "/auth/login",
        body: { password: PASSWORD, code: "000000" },
        auth: "none",
      });
    const missing = async () => call(harness, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: PASSWORD },
      auth: "none",
    });
    for (let i = 0; i < 2; i += 1) {
      const failed = await wrong();
      expect(failed.statusCode).toBe(401);
      expect(failed.json()).toMatchObject({ code: "bad_totp" });
      const required = await missing();
      expect(required.statusCode).toBe(401);
      expect(required.json()).toMatchObject({ code: "totp_required" });
    }
    expect((await wrong()).statusCode).toBe(401);
    expect((await missing()).statusCode).toBe(429);
    harness.clock.t += 15 * 60 * 1000 + 1;
    const disabled = await call(harness, creds, {
      method: "POST",
      path: "/auth/totp/disable",
      body: { currentPassword: PASSWORD, code: totpCode(secret, Math.floor(harness.clock.t / 1000 / 30)) },
    });
    expect(disabled.statusCode).toBe(204);
    expect((await call(harness, undefined, { method: "POST", path: "/auth/login", body: { password: PASSWORD }, auth: "none" })).statusCode).toBe(200);
  });

  it("refuses an expired session and sweeps the row away", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    harness.store.sessions.create({
      id: "expired",
      tokenHash: sha256Hex("expired-token"),
      label: "Firefox · Linux",
      createdAt: NOW - SESSION_TTL_MS,
      lastSeenAt: NOW - SESSION_TTL_MS,
      expiresAt: NOW - 1,
    });
    const expired = await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=expired-token` }, { method: "GET", path: "/me" });
    expect(expired.statusCode).toBe(401);
    // The hourly onRequest sweep removes expired rows.
    harness.clock.t += 60 * 60 * 1000 + 1;
    await call(harness, creds, { method: "GET", path: "/auth/state" });
    expect(harness.store.sessions.get("expired")).toBeUndefined();
    const live = await call(harness, creds, { method: "GET", path: "/me/sessions" });
    expect(live.json()).toMatchObject({ sessions: [{ id: "s1", current: true }] });
  });

  it("keeps the current session and drops the others when the password changes", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    for (const id of ["s2", "s3"]) {
      harness.store.sessions.create({
        id,
        tokenHash: sha256Hex(`${id}-token`),
        label: "Edge · Windows",
        createdAt: NOW,
        lastSeenAt: NOW,
        expiresAt: NOW + SESSION_TTL_MS,
      });
    }
    const changed = await call(harness, creds, {
      method: "POST",
      path: "/auth/password",
      body: { currentPassword: PASSWORD, newPassword: "a-brand-new-password" },
    });
    expect(changed.statusCode).toBe(204);
    expect((await call(harness, creds, { method: "GET", path: "/me" })).statusCode).toBe(200);
    for (const id of ["s2", "s3"]) {
      const stale = await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=${id}-token` }, { method: "GET", path: "/me" });
      expect(stale.statusCode, id).toBe(401);
    }
    const oldPassword = await call(harness, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: PASSWORD },
      auth: "none",
    });
    expect(oldPassword.statusCode).toBe(401);
    const newPassword = await call(harness, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: "a-brand-new-password" },
      auth: "none",
    });
    expect(newPassword.statusCode).toBe(200);
    // Known gap, see the report: API tokens are not tied to the password, so they survive it.
    const token = await call(harness, creds, { method: "GET", path: "/me", auth: "token" });
    expect(token.statusCode).toBe(200);
  });

  it("checks the current password, the new one's length and the session kind", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const missing = await call(harness, creds, { method: "POST", path: "/auth/password", body: {} });
    expect(missing.statusCode).toBe(400);
    const wrong = await call(harness, creds, {
      method: "POST",
      path: "/auth/password",
      body: { currentPassword: "not-it-at-all", newPassword: "a-brand-new-password" },
    });
    expect(wrong.statusCode).toBe(401);
    const short = await call(harness, creds, {
      method: "POST",
      path: "/auth/password",
      body: { currentPassword: PASSWORD, newPassword: "x".repeat(MIN_PASSWORD_LENGTH - 1) },
    });
    expect(short.statusCode).toBe(400);
    const byToken = await call(harness, creds, {
      method: "POST",
      path: "/auth/password",
      body: { currentPassword: PASSWORD, newPassword: "a-brand-new-password" },
      auth: "token",
    });
    expect(byToken.statusCode).toBe(403);
    // Nothing changed, so the old password still works.
    const login = await call(harness, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: PASSWORD },
      auth: "none",
    });
    expect(login.statusCode).toBe(200);
  });

  it("throttles password guessing per address and forgets on success", async () => {
    const harness = await start();
    await signIn(harness);
    const attempt = async (password: string, remoteAddress: string) =>
      harness.app.inject({
        method: "POST",
        url: `${API_BASE}/auth/login`,
        payload: { password },
        remoteAddress,
      });
    for (let i = 0; i < 5; i += 1) {
      expect((await attempt("wrong-password", "198.51.100.7")).statusCode).toBe(401);
    }
    const blocked = await attempt("wrong-password", "198.51.100.7");
    expect(blocked.statusCode).toBe(429);
    // A different address is unaffected, and a correct password still works there.
    expect((await attempt(PASSWORD, "198.51.100.8")).statusCode).toBe(200);
    // The block lifts after the window.
    harness.clock.t += 15 * 60 * 1000 + 1;
    expect((await attempt(PASSWORD, "198.51.100.7")).statusCode).toBe(200);
    // A success clears the counter for that address.
    for (let i = 0; i < 4; i += 1) expect((await attempt("nope", "198.51.100.9")).statusCode).toBe(401);
    expect((await attempt(PASSWORD, "198.51.100.9")).statusCode).toBe(200);
    for (let i = 0; i < 4; i += 1) expect((await attempt("nope", "198.51.100.9")).statusCode).toBe(401);
    expect((await attempt(PASSWORD, "198.51.100.9")).statusCode).toBe(200);
  });

  it("marks the session cookie HttpOnly, Lax and host-only, and Secure behind https", async () => {
    const plain = await start();
    await signIn(plain);
    const login = await call(plain, undefined, {
      method: "POST",
      path: "/auth/login",
      body: { password: PASSWORD },
      auth: "none",
    });
    const cookie = String(login.headers["set-cookie"]);
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain(`Max-Age=${String(Math.floor(SESSION_TTL_MS / 1000))}`);
    expect(cookie).not.toContain("Secure");
    expect(cookie).not.toContain("Domain=");

    const proxied = await start({ trustProxy: true });
    await signIn(proxied);
    const secure = await proxied.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      payload: { password: PASSWORD },
      headers: { "x-forwarded-proto": "https" },
    });
    expect(String(secure.headers["set-cookie"])).toContain("Secure");
  });

  it("requires the CSRF header for session writes and only those", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const bare = await harness.app.inject({
      method: "POST",
      url: `${API_BASE}/me/tokens`,
      headers: { cookie: creds.cookie },
      payload: { label: "laptop" },
    });
    expect(bare.statusCode).toBe(403);
    expect(bare.json()).toMatchObject({ code: "csrf" });
    const wrong = await harness.app.inject({
      method: "POST",
      url: `${API_BASE}/me/tokens`,
      headers: { cookie: creds.cookie, [CSRF_HEADER]: "not-the-csrf-token" },
      payload: { label: "laptop" },
    });
    expect(wrong.statusCode).toBe(403);
    const withHeader = await call(harness, creds, { method: "POST", path: "/me/tokens", body: { label: "laptop" } });
    expect(withHeader.statusCode).toBe(200);
    // Reads need no CSRF header, and a bearer token is not cookie-borne.
    expect((await harness.app.inject({ method: "GET", url: `${API_BASE}/me`, headers: { cookie: creds.cookie } })).statusCode).toBe(200);
    expect(
      (await call(harness, creds, { method: "POST", path: "/me/tokens", body: { label: "cli" }, auth: "token" })).statusCode,
    ).toBe(200);
  });

  it("extends a live session once per minute, capped by the maximum lifetime", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    harness.store.sessions.create({
      id: "old",
      tokenHash: sha256Hex("old-token"),
      label: "Safari · iOS",
      createdAt: NOW - 179 * 24 * 60 * 60 * 1000,
      lastSeenAt: NOW - 2 * SESSION_TOUCH_INTERVAL_MS,
      expiresAt: NOW + 1000,
    });
    const oldResponse = await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=old-token` }, { method: "GET", path: "/me" });
    const renewed = harness.store.sessions.get("old");
    expect(renewed?.expiresAt ?? 0).toBe(NOW - 179 * 24 * 60 * 60 * 1000 + SESSION_MAX_LIFE_MS);
    expect(oldResponse.headers["set-cookie"]).toContain("Max-Age=86400");
    // A second request inside the touch interval leaves the row alone.
    const before = renewed?.lastSeenAt ?? 0;
    await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=old-token` }, { method: "GET", path: "/me" });
    expect(harness.store.sessions.get("old")?.lastSeenAt ?? 0).toBe(before);
    // A session with less than the renew window left is pushed out by a full TTL.
    harness.store.sessions.create({
      id: "young",
      tokenHash: sha256Hex("young-token"),
      label: "Chrome · Windows",
      createdAt: NOW - 86_400_000,
      lastSeenAt: NOW - 2 * SESSION_TOUCH_INTERVAL_MS,
      expiresAt: NOW + SESSION_RENEW_REMAINING_MS - 1000,
    });
    const youngResponse = await call(harness, { ...creds, cookie: `${SESSION_COOKIE}=young-token` }, { method: "GET", path: "/me" });
    expect(harness.store.sessions.get("young")?.expiresAt ?? 0).toBe(NOW + SESSION_TTL_MS);
    expect(youngResponse.headers["set-cookie"]).toContain(`Max-Age=${String(SESSION_TTL_MS / 1000)}`);
  });

  it("uses the one-time local login link only from the server's own loopback", async () => {
    const localLogin = new LocalLoginToken(NOW);
    const harness = await start({ localLogin });
    const remote = await harness.app.inject({
      method: "GET",
      url: `${API_BASE}/local-login?token=${localLogin.token}`,
      remoteAddress: "203.0.113.5",
    });
    expect(remote.statusCode).toBe(410);
    harness.clock.t += LOCAL_LOGIN_TTL_MS;
    const stale = await harness.app.inject({ method: "GET", url: `${API_BASE}/local-login?token=${localLogin.token}` });
    expect(stale.statusCode).toBe(410);
  });
});

describe("webhook authentication", () => {
  it("accepts only a matching token or signature on a hook delivery", async () => {
    const harness = await start();
    const creds = await signIn(harness);
    const rotated = await call(harness, creds, { method: "POST", path: "/bots/main/hook", body: {} });
    expect(rotated.statusCode).toBe(200);
    const token = (rotated.json() as { token: string }).token;
    const raw = '{"text":"hi"}';
    const send = async (query: string, headers: Record<string, string>) =>
      harness.app.inject({
        method: "POST",
        url: `${API_BASE}/hooks/main${query}`,
        headers: { "content-type": "application/json", ...headers },
        payload: raw,
      });

    expect((await send("", {})).statusCode).toBe(401);
    expect((await send("?token=wrong", {})).statusCode).toBe(401);
    expect((await send("", { "x-hub-signature-256": "sha256=0000" })).statusCode).toBe(401);
    // The delivery token doubles as the HMAC secret, so a caller may sign instead of send it.
    expect(
      (await send("", { "x-hub-signature-256": `sha256=${hmacSha256Hex(token, raw)}` })).statusCode,
    ).toBe(503);
    expect((await send(`?token=${token}`, {})).statusCode).toBe(503);
    // 503 = the hook is authenticated but no external-event sink is wired in this harness.
    const accepted = await send(`?token=${token}`, {});
    expect(accepted.json()).toMatchObject({ code: "unavailable" });
  });
});
