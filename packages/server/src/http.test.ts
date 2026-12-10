import { readHistory, sessionFilePath, sessionsDir } from "@pibot/core";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createServer as createNetServer } from "node:net";
import {
  API_BASE,
  BROWSER_SCREEN_VNC_PATH,
  CSRF_HEADER,
  SESSION_COOKIE,
  type BackupInfo,
  type BotConfigView,
  type BotId,
  type ModelOption,
  type Profile,
  type PushSubscriptionRequest,
  type PushSubscriptionView,
  type ServerEvent,
  type ServerFrame,
  type SettingsView,
  type WakeupView,
} from "@pibot/protocol";
import { WebSocket, type RawData } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT } from "./config.js";
import type {
  ApiTokenRecord,
  ApiTokensRepoLike,
  AppStoreLike,
  AuthSessionRecord,
  AuthSessionsRepoLike,
  BotsRepoLike,
  BotRuntimeLike,
  BotSessionLike,
  BusyState,
  DecideInbound,
  InboxRepoLike,
  OwnerRecord,
  OwnerRepoLike,
  SessionPoolLike,
  SettingsRepoLike,
  UsageRepoLike,
  WakeupService,
} from "./contracts.js";
import { hmacSha256Hex, LocalLoginToken, sha256Hex } from "./auth.js";
import { FileSecretsStore } from "./secrets.js";
import type { PushServiceLike } from "./push.js";
import { PushService } from "./push.js";
import { createPibotServer, type PibotServer, type PibotServerOptions } from "./server.js";

const PASSWORD = "correcthorse";
const decideInbound: DecideInbound = (input, state) => {
  if (!state.running) return { action: "prompt", reason: "idle" };
  if (input.kind !== "user") return { action: "follow_up", reason: "auto" };
  return { action: "steer", reason: "steer" };
};

class MemoryOwner implements OwnerRepoLike {
  private row: OwnerRecord | undefined;
  get(): OwnerRecord | undefined {
    return this.row;
  }
  create(input: {
    passwordHash: string;
    displayName: string;
    avatar?: string | null;
    preferencesJson: string;
    createdAt?: number;
  }): OwnerRecord {
    if (this.row !== undefined) throw new Error("owner already exists");
    this.row = {
      userId: "owner",
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      avatar: input.avatar === undefined ? null : input.avatar,
      preferencesJson: input.preferencesJson,
      createdAt: input.createdAt ?? 1,
      totpSecret: null,
      totpLastUsedStep: null,
    };
    return this.row;
  }
  updateProfile(patch: {
    displayName?: string;
    avatar?: string | null;
    preferencesJson?: string;
  }): OwnerRecord | undefined {
    if (this.row === undefined) return undefined;
    this.row = {
      ...this.row,
      displayName: patch.displayName ?? this.row.displayName,
      avatar: patch.avatar !== undefined ? patch.avatar : this.row.avatar,
      preferencesJson: patch.preferencesJson ?? this.row.preferencesJson,
    };
    return this.row;
  }
  setPasswordHash(passwordHash: string): boolean {
    if (this.row === undefined) return false;
    this.row = { ...this.row, passwordHash };
    return true;
  }
  setTotp(secret: string | null, lastUsedStep: number | null = null): boolean {
    if (this.row === undefined) return false;
    this.row = { ...this.row, totpSecret: secret, totpLastUsedStep: lastUsedStep };
    return true;
  }
  setTotpLastUsedStep(step: number): boolean {
    if (this.row === undefined || (this.row.totpLastUsedStep !== null && this.row.totpLastUsedStep >= step)) return false;
    this.row = { ...this.row, totpLastUsedStep: step };
    return true;
  }
}

class MemorySessions implements AuthSessionsRepoLike {
  private readonly rows = new Map<string, AuthSessionRecord>();
  create(input: {
    id: string;
    tokenHash: string;
    label: string;
    createdAt?: number;
    lastSeenAt?: number;
    expiresAt: number;
    ip?: string | null;
  }): AuthSessionRecord {
    const now = input.createdAt ?? 1;
    const row: AuthSessionRecord = {
      id: input.id,
      userId: "owner",
      tokenHash: input.tokenHash,
      label: input.label,
      createdAt: now,
      lastSeenAt: input.lastSeenAt ?? now,
      expiresAt: input.expiresAt,
      ip: input.ip === undefined ? null : input.ip,
    };
    this.rows.set(row.id, row);
    return row;
  }
  get(id: string): AuthSessionRecord | undefined {
    return this.rows.get(id);
  }
  getByTokenHash(tokenHash: string): AuthSessionRecord | undefined {
    return [...this.rows.values()].find((row) => row.tokenHash === tokenHash);
  }
  listLive(now: number): AuthSessionRecord[] {
    return [...this.rows.values()].filter((row) => row.expiresAt > now);
  }
  touch(id: string, lastSeenAt: number, expiresAt: number, ip?: string | null): boolean {
    const row = this.rows.get(id);
    if (row === undefined) return false;
    this.rows.set(id, {
      ...row,
      lastSeenAt,
      expiresAt,
      ip: ip !== undefined ? ip : row.ip,
    });
    return true;
  }
  delete(id: string): boolean {
    return this.rows.delete(id);
  }
  deleteOthers(keepId: string): number {
    let count = 0;
    for (const id of [...this.rows.keys()]) {
      if (id !== keepId) {
        this.rows.delete(id);
        count += 1;
      }
    }
    return count;
  }
  deleteExpired(now: number): number {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (row.expiresAt <= now) {
        this.rows.delete(id);
        count += 1;
      }
    }
    return count;
  }
}

class MemoryTokens implements ApiTokensRepoLike {
  private readonly rows = new Map<string, ApiTokenRecord>();
  create(input: {
    id: string;
    tokenHash: string;
    label: string;
    prefix: string;
    createdAt?: number;
  }): ApiTokenRecord {
    const row: ApiTokenRecord = {
      id: input.id,
      userId: "owner",
      tokenHash: input.tokenHash,
      label: input.label,
      prefix: input.prefix,
      createdAt: input.createdAt ?? 1,
      lastUsedAt: null,
    };
    this.rows.set(row.id, row);
    return row;
  }
  get(id: string): ApiTokenRecord | undefined {
    return this.rows.get(id);
  }
  getByTokenHash(tokenHash: string): ApiTokenRecord | undefined {
    return [...this.rows.values()].find((row) => row.tokenHash === tokenHash);
  }
  list(): ApiTokenRecord[] {
    return [...this.rows.values()];
  }
  delete(id: string): boolean {
    return this.rows.delete(id);
  }
  touchLastUsed(id: string, at: number): boolean {
    const row = this.rows.get(id);
    if (row === undefined) return false;
    this.rows.set(id, { ...row, lastUsedAt: at });
    return true;
  }
}

class MemoryBots implements BotsRepoLike {
  private readonly rows = new Map<string, BotConfigView>();
  count(): number {
    return this.rows.size;
  }
  list(): BotConfigView[] {
    return [...this.rows.values()];
  }
  get(id: string): BotConfigView | undefined {
    return this.rows.get(id);
  }
  create(input: {
    id: string;
    name: string;
    avatar?: string | null;
    persona?: string;
    model?: string;
    contextBudgetTokens?: number | null;
    thinkingLevel?: BotConfigView["thinkingLevel"];
    busyMode?: BotConfigView["busyMode"];
    quietHours?: BotConfigView["quietHours"];
    capabilities?: Partial<BotConfigView["capabilities"]>;
    createdAt?: number;
    updatedAt?: number;
  }): BotConfigView {
    if (this.rows.has(input.id)) throw new Error(`bot already exists: ${input.id}`);
    const now = input.createdAt ?? 1;
    const bot: BotConfigView = {
      id: input.id,
      name: input.name,
      avatar: input.avatar === undefined ? null : input.avatar,
      persona: input.persona ?? "",
      model: input.model ?? "deepseek/deepseek-flash",
      contextBudgetTokens: input.contextBudgetTokens ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
      capabilities: { web: true, image: true, shell: true, mcp: true, memory: true, ...input.capabilities },
      busyMode: input.busyMode ?? "steer",
      quietHours: input.quietHours === undefined ? null : input.quietHours,
      createdAt: now,
      updatedAt: input.updatedAt ?? now,
    };
    this.rows.set(bot.id, bot);
    return bot;
  }
  update(id: string, patch: Partial<Omit<BotConfigView, "id" | "createdAt">>): BotConfigView | undefined {
    const existing = this.rows.get(id);
    if (existing === undefined) return undefined;
    const next: BotConfigView = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.rows.set(id, next);
    return next;
  }
  delete(id: string): boolean {
    return this.rows.delete(id);
  }
  seedDefault(now = 1): BotConfigView | undefined {
    if (this.rows.size > 0) return undefined;
    return this.create({ id: "main", name: "管家", createdAt: now, updatedAt: now });
  }
}

class MemorySettings implements SettingsRepoLike {
  private readonly rows = new Map<string, unknown>();
  get(key: string): unknown {
    return this.rows.get(key);
  }
  set(key: string, value: unknown): void {
    this.rows.set(key, value);
  }
}

class MemoryUsage implements UsageRepoLike {
  readonly rows: Array<{
    date: string;
    botId: string;
    model: string;
    turns: number;
    images: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
  }> = [];
  add(delta: {
    date: string;
    botId: string;
    model: string;
    turns?: number;
    images?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
  }) {
    const existing = this.rows.find(
      (row) => row.date === delta.date && row.botId === delta.botId && row.model === delta.model,
    );
    const next = {
      date: delta.date,
      botId: delta.botId,
      model: delta.model,
      turns: (existing?.turns ?? 0) + (delta.turns ?? 1),
      images: (existing?.images ?? 0) + (delta.images ?? 0),
      inputTokens: (existing?.inputTokens ?? 0) + (delta.inputTokens ?? 0),
      outputTokens: (existing?.outputTokens ?? 0) + (delta.outputTokens ?? 0),
      cacheReadTokens: (existing?.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0),
      cacheWriteTokens: (existing?.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0),
      costUsd: (existing?.costUsd ?? 0) + (delta.costUsd ?? 0),
    };
    if (existing !== undefined) {
      Object.assign(existing, next);
      return existing;
    }
    this.rows.push(next);
    return next;
  }
  listSince(fromDate: string) {
    return this.rows.filter((row) => row.date >= fromDate);
  }
}

class FakeSession implements BotSessionLike {
  readonly botId: BotId;
  running = false;
  disposed = false;
  models: string[] = [];
  apiKeys: Array<{ providerId: string; apiKey: string }> = [];
  activeApiKeys = new Map<string, string>();
  requireProviderKeyForModel = false;
  constructor(botId: BotId) {
    this.botId = botId;
  }
  get isRunning(): boolean {
    return this.running;
  }
  async prompt(): Promise<void> {}
  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async abort(): Promise<void> {}
  subscribe(): () => void {
    return () => undefined;
  }
  async dispose(): Promise<void> {
    this.disposed = true;
  }
  async setModel(modelId: string): Promise<void> {
    if (this.requireProviderKeyForModel) {
      const providerId = modelId.split("/", 1)[0] ?? "";
      if (!this.activeApiKeys.has(providerId)) {
        throw new Error(`No API key for ${modelId}`);
      }
    }
    this.models.push(modelId);
  }
  async setProviderApiKey(providerId: string, apiKey: string): Promise<void> {
    this.apiKeys.push({ providerId, apiKey });
    this.activeApiKeys.set(providerId, apiKey);
  }
  async removeProviderApiKey(providerId: string): Promise<void> {
    this.activeApiKeys.delete(providerId);
  }
}

class FakePool implements SessionPoolLike {
  readonly sessions = new Map<BotId, FakeSession>();
  get(botId: BotId): BotRuntimeLike | undefined {
    const session = this.sessions.get(botId);
    return session === undefined ? undefined : this.runtime(session);
  }
  async getOrCreate(botId: BotId): Promise<BotRuntimeLike> {
    const existing = this.sessions.get(botId);
    if (existing !== undefined) return this.runtime(existing);
    const session = new FakeSession(botId);
    this.sessions.set(botId, session);
    return this.runtime(session);
  }
  subscribe(_listener: (botId: BotId, event: ServerEvent) => void): () => void {
    return () => undefined;
  }
  async dispose(botId: BotId): Promise<void> {
    const session = this.sessions.get(botId);
    if (session === undefined) return;
    this.sessions.delete(botId);
    await session.dispose();
  }
  async disposeAll(): Promise<void> {
    this.sessions.clear();
  }
  private runtime(session: FakeSession): BotRuntimeLike {
    return {
      botId: session.botId,
      session,
      busyState: (): BusyState => ({ running: session.running, activeJobs: 0, compacting: false }),
    };
  }
}

class StubPushService implements PushServiceLike {
  readonly payloads: Array<{ title: string; body: string; url: string; tag?: string }> = [];
  readonly endpoints = new Map<string, PushSubscriptionView>();

  config(): { publicKey: string } {
    return { publicKey: "test-public-key" };
  }
  list(): PushSubscriptionView[] {
    return [...this.endpoints.values()];
  }
  upsert(input: PushSubscriptionRequest, now: number): void {
    this.endpoints.set(input.endpoint, {
      id: Buffer.from(input.endpoint).toString("hex").slice(-16),
      label: input.label ?? "浏览器",
      createdAt: now,
      lastSuccessAt: null,
    });
  }
  remove(endpoint: string): boolean {
    return this.endpoints.delete(endpoint);
  }
  removeById(id: string): boolean {
    for (const [endpoint, view] of this.endpoints) {
      if (view.id === id) return this.endpoints.delete(endpoint);
    }
    return false;
  }
  async sendTest(): Promise<void> {
    await this.notifyProactive({ title: "测试", body: "测试", url: "/", tag: "test" });
  }
  async notifyProactive(payload: { title: string; body: string; url: string; tag?: string }): Promise<void> {
    this.payloads.push(payload);
  }
}

function memoryStore(): AppStoreLike {
  return {
    owner: new MemoryOwner(),
    sessions: new MemorySessions(),
    tokens: new MemoryTokens(),
    bots: new MemoryBots(),
    settings: new MemorySettings(),
    usage: new MemoryUsage(),
  };
}

interface Harness {
  server: PibotServer;
  store: AppStoreLike;
  pool: FakePool;
  dataDir: string;
  secrets: FileSecretsStore;
}

const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.server.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startHttp(
  options: {
    env?: NodeJS.ProcessEnv;
    token?: string;
    now?: () => number;
    trustProxy?: boolean;
    trustedProxies?: string[];
    wakeups?: WakeupService;
    inbox?: InboxRepoLike;
    deliverExternalEvent?: (botId: string, source: string, body: string) => void;
    fetchFn?: typeof fetch;
    pushService?: PushServiceLike;
    backup?: (archivePath: string) => void;
    listModels?: () => ModelOption[];
    localLogin?: LocalLoginToken;
    browser?: PibotServerOptions["browser"];
    readHistory?: PibotServerOptions["readHistory"];
  } = {},
): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-http-"));
  dirs.push(dataDir);
  const store = memoryStore();
  const secrets = new FileSecretsStore(join(dataDir, "secrets.json"), options.env ?? {});
  const pool = new FakePool();
  const server = await createPibotServer({
    ...(options.backup !== undefined ? { backup: options.backup } : {}),
    pool,
    bots: [DEFAULT_BOT],
    dataDir,
    decideInbound,
    readHistory: options.readHistory ?? (() => ({
      messages: [{ id: "m1", botId: "main", role: "user", text: "早", createdAt: 1 }],
      tools: [],
      hasMore: false,
    })),
    store,
    secrets,
    fetchFn: options.fetchFn ?? (async () => new Response("{}", { status: 200 })),
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    ...(options.trustedProxies !== undefined ? { trustedProxies: options.trustedProxies } : {}),
    ...(options.wakeups !== undefined ? { wakeups: options.wakeups } : {}),
    ...(options.inbox !== undefined ? { inbox: options.inbox } : {}),
    ...(options.deliverExternalEvent !== undefined
      ? { deliverExternalEvent: options.deliverExternalEvent }
      : {}),
    ...(options.pushService !== undefined ? { pushService: options.pushService } : {}),
    ...(options.listModels !== undefined ? { listModels: options.listModels } : {}),
    ...(options.localLogin !== undefined ? { localLogin: options.localLogin } : {}),
    ...(options.browser !== undefined ? { browser: options.browser } : {}),
  });
  const harness = { server, store, pool, dataDir, secrets };
  harnesses.push(harness);
  return harness;
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const line = Array.isArray(raw) ? String(raw[0]) : String(raw ?? "");
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(line);
  if (match?.[1] === undefined) throw new Error(`missing ${SESSION_COOKIE}: ${line}`);
  return decodeURIComponent(match[1]);
}

async function setupOwner(harness: Harness, extra: Record<string, string> = {}) {
  const response = await harness.server.app.inject({
    method: "POST",
    url: `${API_BASE}/auth/setup`,
    payload: { password: PASSWORD, displayName: "老陈" },
    headers: extra,
  });
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json() as { csrfToken: string; profile: { displayName: string } };
  return { cookie: cookieOf(response), csrf: body.csrfToken, body };
}

describe("HTTP auth", () => {
  it("returns a conflict for overlapping initial setup requests", async () => {
    const { server, store } = await startHttp();
    const responses = await Promise.all(["first", "second"].map((displayName) => server.app.inject({
      method: "POST", url: `${API_BASE}/auth/setup`, payload: { password: PASSWORD, displayName },
    })));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(store.sessions.listLive(Date.now())).toHaveLength(1);
  });
  it.each([
    { type: "application/json", payload: "{", status: 400 },
    { type: "application/json", payload: JSON.stringify({ password: "x".repeat(1024 * 1024) }), status: 413 },
    { type: "application/octet-stream", payload: "hello", status: 415 },
  ])("preserves parser HTTP $status errors", async ({ type, payload, status }) => {
    const { server } = await startHttp();
    const response = await server.app.inject({
      method: "POST", url: `${API_BASE}/auth/login`, headers: { "content-type": type }, payload,
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ code: "validation" });
  });

  it("keeps field errors in API validation responses", async () => {
    const harness = await startHttp();
    const invalid = await harness.server.app.inject({ method: "POST", url: `${API_BASE}/auth/setup`, payload: { password: "short" } });
    expect(invalid.json()).toMatchObject({ fields: { password: expect.any(String) } });
  });

  it("hides unexpected API errors", async () => {
    const harness = await startHttp();
    const owner = await setupOwner(harness);
    await harness.pool.getOrCreate("main");
    vi.spyOn(harness.pool, "dispose").mockRejectedValue(new Error("private path /srv/keys/secret"));
    const failed = await harness.server.app.inject({
      method: "POST", url: `${API_BASE}/bots/main/reset`,
      headers: { cookie: `${SESSION_COOKIE}=${owner.cookie}`, [CSRF_HEADER]: owner.csrf },
    });
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ code: "internal", message: "服务器内部错误" });
  });

  it("closes a revoked browser's screen connection when its session is deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-http-screen-"));
    dirs.push(dir);
    const path = join(dir, "vnc.sock");
    const vnc = createNetServer();
    await new Promise<void>((resolve) => vnc.listen(path, resolve));
    const harness = await startHttp({ browser: {
      screen: {
        display: () => ({ env: {}, size: { width: 1280, height: 800 }, socket: () => path, alive: () => true, stop: async () => undefined }),
        unavailable: () => undefined,
      },
      handover: { current: () => undefined, resolve: () => false, take: async () => undefined, onOwnerHold: () => () => undefined },
    } });
    const owner = await setupOwner(harness);
    const login = await harness.server.app.inject({ method: "POST", url: `${API_BASE}/auth/login`, payload: { password: PASSWORD } });
    const otherCookie = cookieOf(login);
    const otherSession = harness.store.sessions.getByTokenHash(sha256Hex(otherCookie));
    const url = await harness.server.listen();
    const socket = new WebSocket(`${url.replace(/^http/, "ws")}${API_BASE}${BROWSER_SCREEN_VNC_PATH}`, {
      headers: { Cookie: `${SESSION_COOKIE}=${otherCookie}` },
    });
    let closeCode: number | undefined;
    socket.once("close", (code) => { closeCode = code; });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      const response = await harness.server.app.inject({
        method: "DELETE", url: `${API_BASE}/me/sessions/${otherSession?.id}`,
        headers: { cookie: `${SESSION_COOKIE}=${owner.cookie}`, [CSRF_HEADER]: owner.csrf },
      });
      expect(response.statusCode).toBe(204);
      await vi.waitFor(() => expect(closeCode).toBe(4401));
    } finally {
      socket.terminate();
      await harness.server.close();
      await new Promise<void>((resolve) => vnc.close(() => resolve()));
    }
  });

  it("signs a local owner in once through the one-time link, then lets them set a first password", async () => {
    const localLogin = new LocalLoginToken();
    const harness = await startHttp({ localLogin });
    const url = `${API_BASE}/local-login?token=${localLogin.token}`;
    const remote = await harness.server.app.inject({ method: "GET", url, remoteAddress: "198.51.100.7" });
    expect(remote.statusCode).toBe(410);
    const opened = await harness.server.app.inject({ method: "GET", url });
    expect(opened.statusCode).toBe(302);
    const cookie = cookieOf(opened);
    const again = await harness.server.app.inject({ method: "GET", url });
    expect(again.statusCode).toBe(410);

    const state = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/auth/state`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    const body = state.json() as { signedIn: boolean; csrfToken: string; passwordless?: true; profile: { passwordless?: true } };
    expect(body.signedIn).toBe(true);
    expect(body.profile.passwordless).toBe(true);
    // Signed out, the login page still learns there is no password to type.
    const signedOut = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/auth/state` });
    expect((signedOut.json() as { passwordless?: true }).passwordless).toBe(true);
    const set = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/password`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: body.csrfToken },
      payload: { currentPassword: "", newPassword: "a-first-password-1" },
    });
    expect(set.statusCode).toBe(204);
    const me = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect((me.json() as { passwordless?: true }).passwordless).toBeUndefined();
  });

  it("reports setup required and allows loopback setup", async () => {
    const { server } = await startHttp();
    const state = await server.app.inject({ method: "GET", url: `${API_BASE}/auth/state` });
    expect(state.json()).toMatchObject({
      setupRequired: true,
      setupAllowedHere: true,
      signedIn: false,
    });
    const harness = { server } as Harness;
    const { body } = await setupOwner(harness);
    expect(body.profile.displayName).toBe("老陈");
  });

  it("refuses setup from a non-loopback address or with proxy headers", async () => {
    const { server } = await startHttp();
    const remote = await server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      remoteAddress: "8.8.8.8",
      payload: { password: PASSWORD },
    });
    expect(remote.statusCode).toBe(403);
    expect(remote.json()).toMatchObject({ code: "setup_forbidden" });

    const proxied = await server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      payload: { password: PASSWORD },
      headers: { "x-forwarded-for": "1.2.3.4" },
    });
    expect(proxied.statusCode).toBe(403);
    expect(proxied.json()).toMatchObject({ code: "setup_forbidden" });
  });

  it("closes another browser's open WebSocket when the password changes", async () => {
    const harness = await startHttp();
    const owner = await setupOwner(harness);
    const other = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      payload: { password: PASSWORD },
    });
    const url = await harness.server.listen();
    const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, {
      headers: { Cookie: `${SESSION_COOKIE}=${cookieOf(other)}` },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
    const changed = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/password`,
      headers: { cookie: `${SESSION_COOKIE}=${owner.cookie}`, [CSRF_HEADER]: owner.csrf },
      payload: { currentPassword: PASSWORD, newPassword: "a-new-password-123" },
    });
    expect(changed.statusCode).toBe(204);
    expect(await closed).toBe(4401);
  });

  it("answers chat.previews from the search index, one lookup per chat", async () => {
    const harness = await startHttp();
    const owner = await setupOwner(harness);
    const scopes: unknown[] = [];
    harness.store.search = {
      search: () => [],
      preview: (scope) => {
        scopes.push(scope);
        return "botId" in scope && scope.botId === "main" ? { text: "早上好", at: 42 } : undefined;
      },
    };
    const url = await harness.server.listen();
    const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, {
      headers: { Cookie: `${SESSION_COOKIE}=${owner.cookie}` },
    });
    const frame = await new Promise<ServerFrame>((resolve, reject) => {
      socket.once("open", () => socket.send(JSON.stringify({ id: "p", req: { type: "chat.previews" } })));
      socket.on("message", (data: RawData) => {
        const parsed = JSON.parse(data.toString()) as ServerFrame;
        if (parsed.kind === "res" && parsed.id === "p") resolve(parsed);
      });
      socket.once("error", reject);
    });
    socket.close();
    expect(frame).toMatchObject({
      kind: "res",
      ok: true,
      result: { type: "chat.previews", previews: [{ botId: "main", text: "早上好", at: 42 }] },
    });
    expect(scopes).toContainEqual({ botId: "main" });
  });

  it("logs in with a cookie and logs out", async () => {
    const harness = await startHttp();
    await setupOwner(harness);
    const login = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      payload: { password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const cookie = cookieOf(login);
    const csrf = (login.json() as { csrfToken: string }).csrfToken;
    const me = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ displayName: "老陈" });

    const logout = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/logout`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(logout.statusCode).toBe(204);
    const after = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(after.statusCode).toBe(401);
  });

  it("logs out even when an empty JSON body is declared", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const logout = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/logout`,
      headers: {
        cookie: `${SESSION_COOKIE}=${cookie}`,
        [CSRF_HEADER]: csrf,
        "content-type": "application/json",
      },
      payload: "",
    });
    expect(logout.statusCode, logout.body).toBe(204);
    const me = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(me.statusCode).toBe(401);
    const poisoned = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      headers: { "content-type": "application/json" },
      payload: '{"__proto__":{"x":1},"password":"x"}',
    });
    expect(poisoned.statusCode).toBe(400);
  });

  it("rejects mutating cookie requests without CSRF", async () => {
    const harness = await startHttp();
    const { cookie } = await setupOwner(harness);
    const response = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
      payload: { displayName: "陈" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "csrf" });
  });

  it("rate limits failed logins", async () => {
    const harness = await startHttp();
    await setupOwner(harness);
    let last = { statusCode: 0, body: "" };
    for (let i = 0; i < 6; i += 1) {
      last = await harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/auth/login`,
        payload: { password: "wrong-password-xx" },
      });
    }
    expect(last.statusCode).toBe(429);
    expect(JSON.parse(last.body)).toMatchObject({ code: "rate_limited" });
  });

  it("stops parallel login bursts from bypassing the rate limit", async () => {
    const harness = await startHttp();
    await setupOwner(harness);
    const attempt = (password: string) =>
      harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/auth/login`,
        payload: { password },
      });

    const burst = await Promise.all(Array.from({ length: 10 }, () => attempt("wrong-password-xx")));
    const burstUnauthorized = burst.filter((res) => res.statusCode === 401);
    const burstLimited = burst.filter((res) => res.statusCode === 429);
    expect(burstUnauthorized.length).toBeGreaterThanOrEqual(1);
    expect(burstUnauthorized.length).toBeLessThanOrEqual(2);
    expect(burstLimited.length).toBe(10 - burstUnauthorized.length);
    for (const res of burstLimited) {
      expect(res.json()).toMatchObject({ code: "rate_limited" });
    }

    let sequentialUnauthorized = 0;
    let blockedAt: number | undefined;
    for (let i = 0; i < 6; i += 1) {
      const res = await attempt("wrong-password-xx");
      if (res.statusCode === 401) {
        sequentialUnauthorized += 1;
        continue;
      }
      blockedAt = res.statusCode;
      expect(res.json()).toMatchObject({ code: "rate_limited" });
      break;
    }
    expect(blockedAt).toBe(429);
    expect(burstUnauthorized.length + sequentialUnauthorized).toBeLessThanOrEqual(5);
  });

  it("clears the login failure counter when the fifth attempt succeeds", async () => {
    const harness = await startHttp();
    await setupOwner(harness);
    const attempt = (password: string) =>
      harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/auth/login`,
        payload: { password },
      });

    for (let i = 0; i < 4; i += 1) {
      expect((await attempt("wrong-password-xx")).statusCode).toBe(401);
    }
    expect((await attempt(PASSWORD)).statusCode).toBe(200);
    for (let i = 0; i < 5; i += 1) {
      expect((await attempt("wrong-password-xx")).statusCode).toBe(401);
    }
    expect((await attempt("wrong-password-xx")).statusCode).toBe(429);
  });

  it("releases the password-check slot when verifyPassword throws", async () => {
    const harness = await startHttp();
    await setupOwner(harness);
    harness.store.owner.setPasswordHash("scrypt$3$8$1$00$00");
    for (let i = 0; i < 3; i += 1) {
      const res = await harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/auth/login`,
        payload: { password: PASSWORD },
      });
      expect(res.statusCode).toBe(500);
    }
  });

  it("revokes other sessions when the password changes", async () => {
    const harness = await startHttp();
    const first = await setupOwner(harness);
    const secondLogin = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      payload: { password: PASSWORD },
    });
    const secondCookie = cookieOf(secondLogin);
    const change = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/password`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}`, [CSRF_HEADER]: first.csrf },
      payload: { currentPassword: PASSWORD, newPassword: "newpassword1" },
    });
    expect(change.statusCode).toBe(204);
    const still = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}` },
    });
    expect(still.statusCode).toBe(200);
    const other = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${secondCookie}` },
    });
    expect(other.statusCode).toBe(401);
  });

  it("purges expired sessions at startup and at most hourly on requests", async () => {
    let clock = 1_000_000;
    const harness = await startHttp({ now: () => clock });
    harness.store.sessions.create({
      id: "expired",
      tokenHash: "expired-hash",
      label: "old",
      createdAt: clock - 10,
      lastSeenAt: clock - 10,
      expiresAt: clock - 1,
    });
    clock += 60 * 60 * 1000 + 1;
    await harness.server.app.inject({ method: "GET", url: `${API_BASE}/auth/state` });
    expect(harness.store.sessions.get("expired")).toBeUndefined();
  });

  it("uses forwarded HTTPS and client IP only when trust proxy is enabled", async () => {
    const harness = await startHttp({ trustProxy: true });
    await setupOwner(harness);
    const secure = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      headers: { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.10" },
      payload: { password: PASSWORD },
    });
    expect(secure.statusCode).toBe(200);
    expect(String(secure.headers["set-cookie"])).toContain("Secure");

    for (let index = 0; index < 5; index += 1) {
      await harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/auth/login`,
        headers: { "x-forwarded-for": "203.0.113.11" },
        payload: { password: "wrong-password-xx" },
      });
    }
    const separateClient = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      headers: { "x-forwarded-for": "203.0.113.12" },
      payload: { password: "wrong-password-xx" },
    });
    expect(separateClient.statusCode).toBe(401);
  });
  it("trusts only the configured proxy addresses (e.g. the Docker bridge)", async () => {
    const harness = await startHttp({ trustProxy: true, trustedProxies: ["172.16.0.0/12"] });
    await setupOwner(harness);
    const viaBridge = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      remoteAddress: "172.17.0.1",
      headers: { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.20" },
      payload: { password: PASSWORD },
    });
    expect(viaBridge.statusCode).toBe(200);
    expect(String(viaBridge.headers["set-cookie"])).toContain("Secure");
    const direct = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      remoteAddress: "198.51.100.7",
      headers: { "x-forwarded-proto": "https" },
      payload: { password: PASSWORD },
    });
    expect(direct.statusCode).toBe(200);
    expect(String(direct.headers["set-cookie"])).not.toContain("Secure");
  });
});

describe("HTTP api tokens, settings, bots, usage", () => {
  it("does not change a provider key when other draft fields fail validation", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    harness.secrets.setApiKey("deepseek", "original-key");
    const response = await harness.server.app.inject({
      method: "PUT", url: `${API_BASE}/settings/providers/deepseek`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "replacement-key", modelInfo: { id: 42 } },
    });
    expect(response.statusCode).toBe(400);
    expect(harness.secrets.getApiKey("deepseek")).toBe("original-key");
  });

  it("rejects unavailable bot models before changing the saved configuration", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const previous = harness.store.bots.get("main")?.model;
    const response = await harness.server.app.inject({
      method: "PATCH", url: `${API_BASE}/bots/main`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { model: "unknown/no-such-model" },
    });
    expect(response.statusCode).toBe(400);
    expect(harness.store.bots.get("main")?.model).toBe(previous);
  });

  it("authenticates HTTP and WS with an api token and PIBOT_TOKEN", async () => {
    const harness = await startHttp({ token: "env-token" });
    const { cookie, csrf } = await setupOwner(harness);
    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/me/tokens`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { label: "scripts" },
    });
    expect(created.statusCode).toBe(200);
    const tokenBody = created.json() as { token: string; view: { prefix: string } };
    expect(tokenBody.token.startsWith("pbt_")).toBe(true);
    expect(tokenBody.view.prefix.startsWith("pbt_")).toBe(true);

    const me = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { authorization: `Bearer ${tokenBody.token}` },
    });
    expect(me.statusCode).toBe(200);

    const envMe = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { authorization: "Bearer env-token" },
    });
    expect(envMe.statusCode).toBe(200);

    const queryMe = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me?token=env-token`,
    });
    expect(queryMe.statusCode).toBe(401);

    const url = await harness.server.listen();
    const wsUrl = `${url.replace(/^http/, "ws")}/ws?token=${tokenBody.token}`;
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      socket.on("open", () => {
        socket.close();
        resolve();
      });
      socket.on("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws?token=env-token`);
      socket.on("open", () => {
        socket.close();
        resolve();
      });
      socket.on("error", reject);
    });
  });

  it("never returns plaintext secrets", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const put = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "test-super-secret-key" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain("test-super-secret-key");
    expect(put.json()).toMatchObject({ id: "deepseek", apiKeySet: true, apiKeyFromEnv: false });

    const settings = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/settings`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(settings.body).not.toContain("test-super-secret-key");
    const view = settings.json() as { providers: Array<{ apiKeySet: boolean; apiKeyHint?: string }> };
    expect(view.providers[0]?.apiKeySet).toBe(true);
    expect(view.providers[0]?.apiKeyHint).toBeDefined();
  });

  it("promotes fake bots when their configured model provider gets a key", async () => {
    const harness = await startHttp();
    const fake = harness.store.bots.create({ id: "fake", name: "假机器人", model: "fake/echo" });
    const real = harness.store.bots.create({ id: "real", name: "真实机器人", model: "openai/gpt-4o" });
    await harness.pool.getOrCreate(fake.id);
    const { cookie, csrf } = await setupOwner(harness);

    const put = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/opencode-go`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "test-opencode-go-key" },
    });

    expect(put.statusCode).toBe(200);
    expect(harness.store.bots.get(fake.id)?.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(harness.store.bots.get(real.id)?.model).toBe(real.model);
    expect(harness.pool.sessions.get(fake.id)?.models).toEqual(["opencode-go/deepseek-v4.1-flash"]);
  });

  it("starts a new bot on the demo model while the default cannot run yet", async () => {
    let keyed = false;
    const harness = await startHttp({
      listModels: () => [
        ...(keyed ? [{ id: "opencode-go/deepseek-v4.1-flash", name: "Flash", provider: "opencode-go" as const, providerName: "opencode-go", supportsImages: false }] : []),
        { id: "fake/echo", name: "离线演示模型", provider: "deepseek" as const, providerName: "deepseek", supportsImages: false },
      ],
    });
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };

    await harness.server.app.inject({ method: "POST", url: `${API_BASE}/bots`, headers, payload: { id: "demo", name: "演示" } });
    expect(harness.store.bots.get("demo")?.model).toBe("fake/echo");

    keyed = true;
    await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/opencode-go`,
      headers,
      payload: { apiKey: "test-opencode-go-key" },
    });
    expect(harness.store.bots.get("demo")?.model).toBe("opencode-go/deepseek-v4.1-flash");
    await harness.server.app.inject({ method: "POST", url: `${API_BASE}/bots`, headers, payload: { id: "later", name: "之后" } });
    expect(harness.store.bots.get("later")?.model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  it("does not promote fake bots for an unrelated provider key", async () => {
    const harness = await startHttp();
    const fake = harness.store.bots.create({ id: "fake", name: "假机器人", model: "fake/echo" });
    const { cookie, csrf } = await setupOwner(harness);

    const put = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/openai`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "test-openai-key" },
    });

    expect(put.statusCode).toBe(200);
    expect(harness.store.bots.get(fake.id)?.model).toBe("fake/echo");
  });

  it("makes a newcomer's first key the default when the default cannot run", async () => {
    let secrets: FileSecretsStore | undefined;
    const ready = (provider: "opencode-go" | "deepseek") => secrets?.getApiKey(provider) !== undefined;
    const harness = await startHttp({
      listModels: () => [
        ...(ready("opencode-go") ? [{ id: "opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "opencode-go" as const, providerName: "opencode-go", supportsImages: false }] : []),
        ...(ready("deepseek")
          ? [
              { id: "deepseek/deepseek-flash", name: "DeepSeek Flash", provider: "deepseek" as const, providerName: "deepseek", supportsImages: false },
              { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro", provider: "deepseek" as const, providerName: "deepseek", supportsImages: false },
            ]
          : []),
      ],
    });
    secrets = harness.secrets;
    const onDefault = harness.store.bots.create({ id: "helper", name: "助手", model: "opencode-go/deepseek-v4.1-flash" });
    const ownPick = harness.store.bots.create({ id: "own", name: "自选", model: "anthropic/claude-x" });
    await harness.pool.getOrCreate(onDefault.id);
    const live = harness.pool.sessions.get(onDefault.id);
    if (live === undefined) throw new Error("missing live test session");
    live.requireProviderKeyForModel = true;
    const { cookie, csrf } = await setupOwner(harness);

    const put = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "test-deepseek-key" },
    });

    expect(put.statusCode).toBe(200);
    expect(harness.store.bots.get(onDefault.id)?.model).toBe("deepseek/deepseek-flash");
    expect(harness.store.bots.get(ownPick.id)?.model).toBe(ownPick.model);
    expect(live.apiKeys).toEqual([{ providerId: "deepseek", apiKey: "test-deepseek-key" }]);
    const settings = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect((settings.json() as { defaultModel: string | null }).defaultModel).toBe("deepseek/deepseek-flash");
  });

  it("saves without testing, preserves blank drafts, and refreshes replacement keys", async () => {
    const harness = await startHttp();
    await harness.pool.getOrCreate("main");
    const live = harness.pool.sessions.get("main");
    if (live === undefined) throw new Error("missing live test session");
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };

    const first = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers,
      payload: { apiKey: "first-key" },
    });
    expect(first.statusCode).toBe(200);
    expect(harness.secrets.getApiKey("deepseek")).toBe("first-key");
    expect(live.apiKeys.at(-1)).toEqual({ providerId: "deepseek", apiKey: "first-key" });

    const unchanged = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers,
      payload: {},
    });
    expect(unchanged.statusCode).toBe(200);
    expect(harness.secrets.getApiKey("deepseek")).toBe("first-key");

    const replacement = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers,
      payload: { apiKey: "second-key" },
    });
    expect(replacement.statusCode).toBe(200);
    expect(harness.secrets.getApiKey("deepseek")).toBe("second-key");
    expect(live.apiKeys.at(-1)).toEqual({ providerId: "deepseek", apiKey: "second-key" });

    const blank = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers,
      payload: { apiKey: "" },
    });
    expect(blank.statusCode).toBe(400);
    expect(harness.secrets.getApiKey("deepseek")).toBe("second-key");

    const cleared = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers,
      payload: { apiKey: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(harness.secrets.getApiKey("deepseek")).toBeUndefined();
    expect(live.activeApiKeys.has("deepseek")).toBe(false);
  });

  it("treats env provider keys as read-only", async () => {
    const harness = await startHttp({ env: { DEEPSEEK_API_KEY: "test-key-from-env" } });
    const { cookie, csrf } = await setupOwner(harness);
    const settings = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/settings`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(settings.body).not.toContain("test-key-from-env");
    const providers = (settings.json() as { providers: Array<{ id: string; apiKeySet: boolean; apiKeyFromEnv: boolean }> }).providers;
    expect(providers.find((row) => row.id === "deepseek")).toMatchObject({
      id: "deepseek",
      apiKeySet: true,
      apiKeyFromEnv: true,
    });
    const put = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "test-new-key" },
    });
    expect(put.statusCode).toBe(400);
  });

  it("tests provider slots with injected fetch and Chinese errors", async () => {
    const seen: string[] = [];
    const harness = await startHttp({
      fetchFn: async (input) => {
        seen.push(String(input));
        return new Response("{}", { status: 200 });
      },
    });
    const { cookie, csrf } = await setupOwner(harness);
    const missing = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/settings/providers/search/test`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(missing.json()).toMatchObject({ ok: false, message: "请选择搜索引擎（Tavily、Brave 或 SearXNG）" });

    await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/providers/deepseek`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { apiKey: "test-key" },
    });
    // A chat provider is probed through pi, i.e. a real request to the provider: the test only
    // covers the slot requests it can fake, and chat providers keep their preflight error here.
    const chat = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/settings/providers/openai/test`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(chat.json()).toMatchObject({ ok: false, message: "未配置 API 密钥" });
    expect(seen.some((url) => url.includes("deepseek.com"))).toBe(false);
  });

  it("tries unsaved values, lists custom models and explains failures", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const harness = await startHttp({
      fetchFn: async (input, init) => {
        const url = String(input);
        seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
        if (url.includes("opencode.ai")) return new Response("{}", { status: 401 });
        if (url.includes("dashscope.aliyuncs.com/api/v1/models")) {
          return new Response(JSON.stringify({
            output: {
              total: 2,
              page_no: 1,
              page_size: 100,
              models: [
                {
                  model: "qwen-max",
                  name: "通义千问 Max",
                  capabilities: ["Reasoning"],
                  model_info: { context_window: 131072, max_output_tokens: 16384 },
                },
                { model: "llama-3", name: "Llama 3", capabilities: [] },
              ],
            },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ id: "qwen-max" }, { id: "llama-3" }, { id: "qwen-max" }] }), { status: 200 });
      },
    });
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const custom = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/settings/providers/custom/test`,
      headers,
      payload: { baseUrl: "http://relay.example.test/v1", apiKey: "test-draft-key" },
    });
    expect(custom.json()).toMatchObject({ ok: true, models: ["llama-3", "qwen-max"] });
    expect(seen[0]).toEqual({ url: "http://relay.example.test/v1/models", auth: "Bearer test-draft-key" });

    const bailian = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/settings/providers/qwen-token-plan-cn/test`,
      headers,
      payload: { baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKey: "bailian-key" },
    });
    expect(bailian.json()).toMatchObject({ ok: true, models: ["llama-3", "qwen-max"] });
    expect(bailian.json()).toMatchObject({
      modelDetails: expect.arrayContaining([
        expect.objectContaining({ id: "qwen-max", name: "通义千问 Max", reasoning: true, contextWindow: 131072, maxTokens: 16384 }),
        expect.objectContaining({ id: "llama-3", reasoning: false }),
      ]),
    });
    expect(seen[1]).toEqual({ url: "https://dashscope.aliyuncs.com/api/v1/models?page_no=1&page_size=100", auth: "Bearer bailian-key" });

    // the browser sends a JSON content type with an empty body: the saved values are used
    const saved = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/settings/providers/image/test`,
      headers: { ...headers, "content-type": "application/json" },
    });
    expect(saved.json()).toMatchObject({ ok: false, message: "未配置接口地址" });
    expect(seen).toHaveLength(2);
  });

  it("patches bot capabilities", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const patched = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { capabilities: { web: false } },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as BotConfigView).capabilities).toMatchObject({ web: false, image: true, shell: true });
  });

  it("switches a bot's memory capability off and on", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const off = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { capabilities: { memory: false } },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect((off.json() as BotConfigView).capabilities.memory).toBe(false);

    const on = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { capabilities: { memory: true } },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect((on.json() as BotConfigView).capabilities.memory).toBe(true);
  });

  it("round-trips mutedBots in the owner profile, deduping and dropping non-strings", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };

    const before = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/me`, headers });
    expect((before.json() as Profile).preferences.mutedBots).toEqual([]);

    const patched = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/me`,
      headers,
      payload: { preferences: { mutedBots: ["main", "main", 7, null, "work"] } },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect((patched.json() as Profile).preferences.mutedBots).toEqual(["main", "work"]);

    const after = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/me`, headers });
    expect((after.json() as Profile).preferences.mutedBots).toEqual(["main", "work"]);

    // A preference patch that does not mention mutedBots keeps the stored list.
    const other = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/me`,
      headers,
      payload: { preferences: { enterToSend: false } },
    });
    expect((other.json() as Profile).preferences).toMatchObject({
      enterToSend: false,
      mutedBots: ["main", "work"],
    });
  });

  it("backs up into dataDir/backups and keeps the newest five", async () => {
    let clock = Date.UTC(2026, 9, 30, 12, 0, 0);
    const harness = await startHttp({
      now: () => clock,
      backup: (archivePath) => writeFileSync(archivePath, "tgz"),
    });
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    let last: BackupInfo | undefined;
    for (let i = 0; i < 7; i += 1) {
      clock += 60_000;
      const res = await harness.server.app.inject({ method: "POST", url: `${API_BASE}/settings/backup`, headers });
      expect(res.statusCode, res.body).toBe(200);
      last = res.json() as BackupInfo;
    }
    expect(last?.path).toMatch(/backups\/pibot-20261030-1207\d\d\.tgz$/);
    expect(readdirSync(join(harness.dataDir, "backups"))).toHaveLength(5);
    const settings = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/settings`, headers });
    expect((settings.json() as SettingsView).data.lastBackup?.path).toBe(last?.path);
  });

  it("defers daily catch-up backup until 60s after ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    try {
      const backup = vi.fn((archivePath: string) => writeFileSync(archivePath, "tgz"));
      const harness = await startHttp({
        now: () => Date.UTC(2026, 9, 30, 12, 0, 0),
        backup,
      });
      harness.store.settings.set("backup", { daily: true });
      await harness.server.app.ready();
      expect(backup).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(backup).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up partial archives and returns 500 when backup fails", async () => {
    const harness = await startHttp({
      now: () => Date.UTC(2026, 9, 30, 12, 0, 0),
      backup: (archivePath) => {
        expect(archivePath).toMatch(/\.partial$/);
        writeFileSync(archivePath, "half");
        throw new Error("disk full");
      },
    });
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    mkdirSync(join(harness.dataDir, "backups"), { recursive: true });
    writeFileSync(join(harness.dataDir, "backups", "pibot-20261029-000000.tgz.partial"), "stale");
    const res = await harness.server.app.inject({ method: "POST", url: `${API_BASE}/settings/backup`, headers });
    expect(res.statusCode, res.body).toBe(500);
    expect(res.json()).toMatchObject({ code: "backup_failed" });
    expect(readdirSync(join(harness.dataDir, "backups"))).toEqual([]);
  });

  it("saves the approval mode and rejects unknown ones", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const put = (payload: Record<string, unknown>) =>
      harness.server.app.inject({ method: "PUT", url: `${API_BASE}/settings/security`, headers, payload });
    const saved = await put({ approvalMode: "every" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ approvalMode: "every", approvalTimeoutSec: 300 });
    expect((await put({ approvalMode: "yolo" })).statusCode).toBe(400);
  });

  it("lists saved request_secret keys by name and forgets one", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    harness.secrets.setSecret("GH_PW", "pw-value-1", "github.com");
    const settings = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/settings`, headers });
    expect(settings.json()).toMatchObject({ savedSecrets: [{ name: "GH_PW", site: "github.com" }] });
    expect(settings.body).not.toContain("pw-value-1");
    const forget = (name: string) =>
      harness.server.app.inject({ method: "DELETE", url: `${API_BASE}/settings/secrets/${name}`, headers });
    expect((await forget("GH_PW")).statusCode).toBe(204);
    expect(harness.secrets.getSiteSecret("GH_PW")).toBeUndefined();
    expect((await forget("GH_PW")).statusCode).toBe(404);
  });

  it("reads, changes and resets the server timezone", async () => {
    const original = process.env["TZ"];
    try {
      const harness = await startHttp();
      const { cookie, csrf } = await setupOwner(harness);
      const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
      const put = (timezone: string | null) =>
        harness.server.app.inject({ method: "PUT", url: `${API_BASE}/settings/timezone`, headers, payload: { timezone } });
      const set = await put("Asia/Tokyo");
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ timezone: "Asia/Tokyo", custom: true });
      expect(process.env["TZ"]).toBe("Asia/Tokyo");
      const bad = await put("Mars/Base");
      expect(bad.statusCode).toBe(400);
      const reset = await put(null);
      expect(reset.json()).toMatchObject({ custom: false });
      const got = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/settings/timezone`, headers });
      expect((got.json() as { timezone: string; systemTimezone: string }).timezone).toBe(
        (got.json() as { systemTimezone: string }).systemTimezone,
      );
    } finally {
      if (original === undefined) delete process.env["TZ"];
      else process.env["TZ"] = original;
    }
  });

  it("supports bot CRUD and refuses deleting the last bot", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const list = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(list.json()).toMatchObject({ bots: [{ id: "main", name: "管家" }] });

    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { id: "work", name: "工作" },
    });
    expect(created.statusCode).toBe(201);

    const last = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/main`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(last.statusCode).toBe(204);

    const refused = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/work`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "conflict" });
  });

  it("sets, clears and validates a per-bot context budget", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots`,
      headers,
      payload: { id: "ctx", name: "预算", contextBudgetTokens: 0 },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect((created.json() as BotConfigView).contextBudgetTokens).toBe(0);

    const set = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { contextBudgetTokens: 64_000 },
    });
    expect(set.statusCode, set.body).toBe(200);
    expect((set.json() as BotConfigView).contextBudgetTokens).toBe(64_000);

    const full = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { contextBudgetTokens: 0 },
    });
    expect(full.json()).toMatchObject({ contextBudgetTokens: 0 });

    const cleared = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { contextBudgetTokens: null },
    });
    expect(cleared.json()).toMatchObject({ contextBudgetTokens: null });

    const invalid = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { contextBudgetTokens: 1_000 },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("sets, clears and validates per-bot thinking without discarding the session", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots`,
      headers,
      payload: { id: "deep", name: "深想", thinkingLevel: "max" },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect((created.json() as BotConfigView).thinkingLevel).toBe("max");

    await harness.pool.getOrCreate("main");
    const before = harness.pool.sessions.get("main");
    const set = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { thinkingLevel: "high" },
    });
    expect(set.statusCode, set.body).toBe(200);
    expect((set.json() as BotConfigView).thinkingLevel).toBe("high");
    // The next turn reads the latest level, so history and queued callers keep their session.
    expect(before?.disposed).toBe(false);
    expect(harness.pool.sessions.get("main")).toBe(before);

    const cleared = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { thinkingLevel: null },
    });
    expect(cleared.json()).toMatchObject({ thinkingLevel: null });

    const invalid = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main`,
      headers,
      payload: { thinkingLevel: "xhigh" },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("creates and patches bot capabilities with a server-side merge", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots`,
      headers,
      payload: { id: "quiet", name: "安静", capabilities: { shell: false } },
    });
    expect(created.json()).toMatchObject({ capabilities: { web: true, image: true, shell: false } });

    const patched = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/quiet`,
      headers,
      payload: { capabilities: { web: false } },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({ capabilities: { web: false, image: true, shell: false } });

    const invalid = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/quiet`,
      headers,
      payload: { capabilities: { telepathy: true } },
    });
    expect(invalid.statusCode).toBe(400);

    const invalidModel = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots`,
      headers,
      payload: { id: "unknown-model", name: "未知模型", model: "no-such-provider/no-such-model" },
    });
    expect(invalidModel.statusCode).toBe(400);
    expect(harness.store.bots.get("unknown-model")).toBeUndefined();
  });

  it("archives the session file on reset", async () => {
    const harness = await startHttp({ now: () => 42 });
    const { cookie, csrf } = await setupOwner(harness);
    mkdirSync(join(harness.dataDir, "sessions"), { recursive: true });
    const sessionFile = join(harness.dataDir, "sessions", "main.jsonl");
    writeFileSync(sessionFile, '{"hello":1}\n');
    await harness.pool.getOrCreate("main");
    const reset = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/reset`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(reset.statusCode).toBe(204);
    expect(readFileSync(join(harness.dataDir, "archive", "main-42.jsonl"), "utf8")).toContain("hello");
  });

  it("returns accumulated usage rows", async () => {
    // A fixed clock keeps the rows below inside the 30-day window whatever today is.
    const harness = await startHttp({ now: () => new Date(2026, 9, 30, 12).getTime() });
    const { cookie } = await setupOwner(harness);
    harness.store.usage.add({
      date: "2026-10-28",
      botId: "main",
      model: "deepseek/deepseek-flash",
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 1,
      costUsd: 0.01,
    });
    harness.store.usage.add({
      date: "2026-10-28",
      botId: "main",
      model: "deepseek/deepseek-flash",
      inputTokens: 5,
      outputTokens: 1,
      costUsd: 0.02,
    });
    const report = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me/usage?days=30`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(report.statusCode).toBe(200);
    expect(report.json()).toMatchObject({
      days: 30,
      rows: [
        {
          date: "2026-10-28",
          botId: "main",
          model: "deepseek/deepseek-flash",
          turns: 2,
          inputTokens: 15,
          outputTokens: 5,
          cacheReadTokens: 1,
          costUsd: 0.03,
        },
      ],
    });
  });
  it("accepts image uploads larger than 1 MiB and serves them back", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const boundary = "----pibot-test";
    const image = Buffer.alloc(3 * 1024 * 1024, 7);
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\n` +
          "Content-Type: image/png\r\n\r\n",
      ),
      image,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const upload = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/media`,
      payload,
      headers: {
        cookie: `${SESSION_COOKIE}=${cookie}`,
        [CSRF_HEADER]: csrf,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
    });
    expect(upload.statusCode, upload.body).toBe(200);
    const attachment = upload.json() as { url: string; mimeType: string };
    expect(attachment.mimeType).toBe("image/png");
    const fetched = await harness.server.app.inject({
      method: "GET",
      url: attachment.url,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.rawPayload.length).toBe(image.length);
    expect(fetched.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(fetched.headers["content-disposition"]).toBe("inline");
  });

  it("accepts video uploads up to 20 MB as video attachments", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const boundary = "----pibot-test";
    const upload = (bytes: number) =>
      harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/media`,
        payload: Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\n` +
              "Content-Type: video/mp4\r\n\r\n",
          ),
          Buffer.alloc(bytes, 7),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          [CSRF_HEADER]: csrf,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
      });
    const ok = await upload(12 * 1024 * 1024);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ kind: "video", mimeType: "video/mp4", name: "clip.mp4" });
    expect((ok.json() as { url: string }).url).toMatch(/\.mp4$/);
    const tooBig = await upload(20 * 1024 * 1024 + 1);
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.body).toContain("视频不能超过 20 MB");
  });

  it("accepts UTF-8 documents and rejects unsupported or invalid text uploads", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const upload = (filename: string, data: Buffer) => {
      const boundary = "----pibot-doc-test";
      return harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/media`,
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
          data,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          [CSRF_HEADER]: csrf,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
      });
    };
    const markdown = await upload("readme.md", Buffer.from("# 你好\n"));
    expect(markdown.statusCode, markdown.body).toBe(200);
    expect(markdown.json()).toMatchObject({ kind: "file", name: "readme.md", size: 9, mimeType: "text/markdown; charset=utf-8" });
    expect((markdown.json() as { url: string }).url).toMatch(/\.md$/);
    const python = await upload("script.py", Buffer.from("print('ok')\n"));
    expect(python.statusCode).toBe(200);
    expect(python.json()).toMatchObject({ kind: "file", name: "script.py" });
    const pdf = await upload("report.pdf", Buffer.from("%PDF-1.7"));
    expect(pdf.statusCode).toBe(200);
    expect(pdf.json()).toMatchObject({ kind: "file", name: "report.pdf", mimeType: "application/pdf" });
    expect((await upload("disk.iso", Buffer.from("CD001"))).statusCode).toBe(400);
    const invalid = await upload("broken.txt", Buffer.from([0xc3, 0x28]));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toContain("UTF-8");
    const tooBig = await upload("large.md", Buffer.alloc(10 * 1024 * 1024 + 1, 65));
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.body).toContain("10 MB");
  });

  it("takes uploads by file name: archives, executables and Office files are stored, never run", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const upload = (filename: string, data: Buffer, mimeType = "application/octet-stream") => {
      const boundary = "----pibot-type-test";
      return harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/media`,
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`),
          data,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
        headers: {
          cookie: `${SESSION_COOKIE}=${cookie}`,
          [CSRF_HEADER]: csrf,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
      });
    };
    const binary = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00]);
    // A .docx is a zip. Its MIME type says "openxmlformats", which once read as text and failed the UTF-8 check.
    const docx = await upload("report.docx", binary);
    expect(docx.statusCode, docx.body).toBe(200);
    expect(docx.json()).toMatchObject({ kind: "file", name: "report.docx" });
    const zip = await upload("project.zip", binary, "application/x-zip-compressed");
    expect(zip.statusCode, zip.body).toBe(200);
    expect(zip.json()).toMatchObject({ kind: "file", name: "project.zip", mimeType: "application/zip" });

    const exe = await upload("setup.exe", Buffer.from("MZ\x90\x00"), "application/x-msdownload");
    expect(exe.statusCode, exe.body).toBe(200);
    expect(exe.json()).toMatchObject({ kind: "file", name: "setup.exe", mimeType: "application/octet-stream" });
    const url = (exe.json() as { url: string }).url;
    // Stored under a name the server made up, with no execute bit, and served only as a download.
    expect(url).toMatch(/\/media\/[0-9a-f-]{36}\.exe$/);
    expect(statSync(join(harness.dataDir, "media", basename(url))).mode & 0o111).toBe(0);
    const fetched = await harness.server.app.inject({ method: "GET", url, headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.headers["content-type"]).toBe("application/octet-stream");
    expect(fetched.headers["content-disposition"]).toBe("attachment");
    expect(fetched.headers["x-content-type-options"]).toBe("nosniff");

    // The browser's MIME type does not decide: a .flac sent as audio/x-flac is still audio, a .png sent with none still an image.
    const flac = await upload("song.flac", Buffer.from("fLaC"), "audio/x-flac");
    expect(flac.statusCode, flac.body).toBe(200);
    expect(flac.json()).toMatchObject({ kind: "audio", mimeType: "audio/flac" });
    const png = await upload("shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]), "");
    expect(png.statusCode, png.body).toBe(200);
    expect(png.json()).toMatchObject({ kind: "image", mimeType: "image/png" });

    // Not on the list, no extension, or a path instead of a name: refused.
    for (const name of ["disk.iso", "Makefile", "../setup.exe", "dir\\setup.exe"]) {
      const refused = await upload(name, binary);
      expect(refused.statusCode, name).toBe(400);
    }
  });

  it("transcribes authenticated audio uploads and rejects missing or invalid providers", async () => {
    const harness = await startHttp({ fetchFn: async () => Response.json({ text: "你好" }) });
    const { cookie, csrf } = await setupOwner(harness);
    const boundary = "----pibot-transcribe";
    const upload = (mimeType: string, bytes: Buffer) => harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/transcribe`,
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.webm"\r\nContent-Type: ${mimeType}\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
      headers: {
        cookie: `${SESSION_COOKIE}=${cookie}`,
        [CSRF_HEADER]: csrf,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
    });
    const missing = await upload("audio/webm", Buffer.from("audio"));
    expect(missing.statusCode).toBe(409);
    harness.store.settings.set("provider:transcribe", { baseUrl: "https://stt.example/v1" });
    const ok = await upload("audio/webm", Buffer.from("audio"));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ text: "你好" });
    const invalid = await upload("image/png", Buffer.from("image"));
    expect(invalid.statusCode).toBe(400);
    const tooBig = await upload("audio/webm", Buffer.alloc(25 * 1024 * 1024 + 1));
    expect(tooBig.statusCode).toBe(413);
  });

  it("streams media with byte ranges and downloads non-media files", async () => {
    const harness = await startHttp();
    const { cookie } = await setupOwner(harness);
    mkdirSync(join(harness.dataDir, "media"), { recursive: true });
    const video = Buffer.from(Array.from({ length: 100 }, (_, index) => index));
    writeFileSync(join(harness.dataDir, "media", "clip.mp4"), video);
    writeFileSync(join(harness.dataDir, "media", "page.html"), "<script>alert(1)</script>");
    const get = (file: string, range?: string) =>
      harness.server.app.inject({
        method: "GET",
        url: `${API_BASE}/media/${file}`,
        headers: { cookie: `${SESSION_COOKIE}=${cookie}`, ...(range !== undefined ? { range } : {}) },
      });

    const whole = await get("clip.mp4");
    expect(whole.statusCode).toBe(200);
    expect(whole.headers["content-type"]).toBe("video/mp4");
    expect(whole.headers["accept-ranges"]).toBe("bytes");
    expect(whole.rawPayload.equals(video)).toBe(true);

    const part = await get("clip.mp4", "bytes=10-19");
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 10-19/100");
    expect(part.rawPayload.equals(video.subarray(10, 20))).toBe(true);

    expect((await get("clip.mp4", "bytes=200-")).statusCode).toBe(416);

    const page = await get("page.html");
    expect(page.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(page.headers["content-disposition"]).toBe("attachment");
  });

  it("adds security headers to every HTTP response", async () => {
    const harness = await startHttp();
    const response = await harness.server.app.inject({ method: "GET", url: "/healthz" });
    expect(response.headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "x-frame-options": "DENY",
    });
  });

  it("hides health counters from unauthenticated non-loopback callers", async () => {
    const harness = await startHttp();
    const remote = await harness.server.app.inject({ method: "GET", url: "/healthz", remoteAddress: "198.51.100.7" });
    expect(remote.json()).toEqual({ ok: true });

    const local = await harness.server.app.inject({ method: "GET", url: "/healthz", remoteAddress: "127.0.0.1" });
    expect(local.json()).toMatchObject({ ok: true, liveSessions: 0, wsClients: 0, inboxQueuedRows: 0 });

    const forwarded = await harness.server.app.inject({
      method: "GET",
      url: "/healthz",
      remoteAddress: "127.0.0.1",
      headers: { host: "localhost", "x-forwarded-for": "198.51.100.7" },
    });
    expect(forwarded.json()).toEqual({ ok: true });

    const nonLoopbackHost = await harness.server.app.inject({
      method: "GET",
      url: "/healthz",
      remoteAddress: "127.0.0.1",
      headers: { host: "example.com" },
    });
    expect(nonLoopbackHost.json()).toEqual({ ok: true });

    const { cookie } = await setupOwner(harness);
    const authenticated = await harness.server.app.inject({
      method: "GET",
      url: "/healthz",
      remoteAddress: "198.51.100.7",
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(authenticated.json()).toMatchObject({ ok: true, liveSessions: 0, wsClients: 0, inboxQueuedRows: 0 });
  });

  it("revokes sessions and API tokens immediately", async () => {
    const harness = await startHttp();
    const first = await setupOwner(harness);
    const second = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/login`,
      payload: { password: PASSWORD },
    });
    const secondCookie = cookieOf(second);
    const sessions = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me/sessions`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}` },
    });
    const sessionRows = sessions.json() as { sessions: Array<{ id: string; current: boolean }> };
    const target = sessionRows.sessions.find((row) => !row.current);
    expect(target).toBeDefined();
    const deleteSession = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/me/sessions/${target?.id ?? "missing"}`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}`, [CSRF_HEADER]: first.csrf },
    });
    expect(deleteSession.statusCode).toBe(204);
    const revoked = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { cookie: `${SESSION_COOKIE}=${secondCookie}` },
    });
    expect(revoked.statusCode).toBe(401);
    const missingSession = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/me/sessions/unknown`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}`, [CSRF_HEADER]: first.csrf },
    });
    expect(missingSession.statusCode).toBe(404);

    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/me/tokens`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}`, [CSRF_HEADER]: first.csrf },
      payload: { label: "revoke" },
    });
    const token = (created.json() as { token: string; view: { id: string } });
    const deleteToken = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/me/tokens/${token.view.id}`,
      headers: { cookie: `${SESSION_COOKIE}=${first.cookie}`, [CSRF_HEADER]: first.csrf },
    });
    expect(deleteToken.statusCode).toBe(204);
    const revokedToken = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/me`,
      headers: { authorization: `Bearer ${token.token}` },
    });
    expect(revokedToken.statusCode).toBe(401);
  });
});

describe("HTTP model fallback and push", () => {
  it("stores and validates the global fallback model and thinking level", async () => {
    const harness = await startHttp();
    const { cookie, csrf } = await setupOwner(harness);
    const initial = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      defaultModel: null,
      enabledModels: {},
      fallbackModel: null,
      thinkingLevel: "medium",
      subagentThinkingLevel: "high",
      contextBudgetTokens: null,
    });

    const updated = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { fallbackModel: "opencode-go/deepseek-v4.1-flash" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({
      defaultModel: null,
      enabledModels: {},
      fallbackModel: "opencode-go/deepseek-v4.1-flash",
      thinkingLevel: "medium",
      subagentThinkingLevel: "high",
      contextBudgetTokens: null,
    });

    const thinking = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { thinkingLevel: "max" },
    });
    expect(thinking.json()).toMatchObject({
      fallbackModel: "opencode-go/deepseek-v4.1-flash",
      thinkingLevel: "max",
      subagentThinkingLevel: "high",
    });

    const subThinking = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { subagentThinkingLevel: "low" },
    });
    expect(subThinking.json()).toMatchObject({ thinkingLevel: "max", subagentThinkingLevel: "low" });

    const budget = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { contextBudgetTokens: 64_000 },
    });
    expect(budget.json()).toMatchObject({ contextBudgetTokens: 64_000 });

    const fullBudget = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { contextBudgetTokens: 0 },
    });
    expect(fullBudget.json()).toMatchObject({ contextBudgetTokens: 0 });

    const resetBudget = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { contextBudgetTokens: null },
    });
    expect(resetBudget.json()).toMatchObject({ contextBudgetTokens: null });

    const badBudget = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { contextBudgetTokens: 1_000 },
    });
    expect(badBudget.statusCode).toBe(400);

    const badThinking = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { thinkingLevel: "xhigh" },
    });
    expect(badThinking.statusCode).toBe(400);

    const badSubThinking = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { subagentThinkingLevel: "xhigh" },
    });
    expect(badSubThinking.statusCode).toBe(400);

    const invalid = await harness.server.app.inject({
      method: "PUT",
      url: `${API_BASE}/settings/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { fallbackModel: "unknown/no-such-model" },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("offers only enabled models and moves bots on the old default to a new default", async () => {
    const models: ModelOption[] = [
      { id: "opencode-go/deepseek-v4.1-flash", name: "Flash", provider: "opencode-go", providerName: "opencode-go", supportsImages: false },
      { id: "opencode-go/kimi-k3", name: "Kimi", provider: "opencode-go", providerName: "opencode-go", supportsImages: false },
      { id: "deepseek/deepseek-pro", name: "Pro", provider: "deepseek", providerName: "deepseek", supportsImages: false },
    ];
    const harness = await startHttp({ listModels: () => models });
    const { cookie, csrf } = await setupOwner(harness);
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const put = (payload: Record<string, unknown>) =>
      harness.server.app.inject({ method: "PUT", url: `${API_BASE}/settings/models`, headers, payload });
    const listed = async (query = "") =>
      ((await harness.server.app.inject({ method: "GET", url: `${API_BASE}/models${query}`, headers })).json() as {
        models: ModelOption[];
      }).models.map((model) => model.id);

    expect(await listed()).toHaveLength(3);
    expect((await put({ enabledModels: { "opencode-go": ["opencode-go/kimi-k3"] } })).statusCode).toBe(200);
    expect(await listed()).toEqual(["opencode-go/kimi-k3", "deepseek/deepseek-pro"]);
    expect(await listed("?all=1")).toHaveLength(3);
    expect((await put({ defaultModel: "opencode-go/deepseek-v4.1-flash" })).statusCode).toBe(400);

    await harness.server.app.inject({ method: "POST", url: `${API_BASE}/bots`, headers, payload: { id: "follower", name: "Follower" } });
    expect(harness.store.bots.get("follower")?.model).toBe("opencode-go/deepseek-v4.1-flash");
    await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots`,
      headers,
      payload: { id: "picked", name: "Picked", model: "deepseek/deepseek-pro" },
    });

    const updated = await put({ defaultModel: "opencode-go/kimi-k3" });
    expect(updated.json()).toMatchObject({ defaultModel: "opencode-go/kimi-k3" });
    expect(harness.store.bots.get("follower")?.model).toBe("opencode-go/kimi-k3");
    expect(harness.store.bots.get("picked")?.model).toBe("deepseek/deepseek-pro");

    await harness.server.app.inject({ method: "POST", url: `${API_BASE}/bots`, headers, payload: { id: "fresh", name: "Fresh" } });
    expect(harness.store.bots.get("fresh")?.model).toBe("opencode-go/kimi-k3");

    expect((await put({ enabledModels: { "opencode-go": null } })).json()).toMatchObject({ enabledModels: {} });
  });

  it("supports push CRUD, sends only without a live WS, and drops 410 subscriptions", async () => {
    const push = new StubPushService();
    const harness = await startHttp({ pushService: push });
    const { cookie, csrf } = await setupOwner(harness);
    const config = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/push/config`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(config.statusCode).toBe(200);
    expect(config.json()).toEqual({ publicKey: "test-public-key" });

    const subscription = {
      endpoint: "https://push.example/subscription-1",
      keys: { p256dh: "p256dh", auth: "auth" },
      label: "测试浏览器",
    };
    const added = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/push/subscriptions`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: subscription,
    });
    expect(added.statusCode).toBe(204);
    const listed = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/push/subscriptions`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(listed.json()).toMatchObject({ subscriptions: [{ label: "测试浏览器" }] });

    harness.server.broadcast({
      type: "message.end",
      botId: "main",
      messageId: "job-message",
      message: {
        id: "job-message",
        botId: "main",
        role: "assistant",
        text: "后台任务已完成",
        origin: "job",
        createdAt: 1,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push.payloads).toHaveLength(1);
    expect(push.payloads[0]).toMatchObject({ tag: "bot-main", url: "/chat/main" });

    const url = await harness.server.listen();
    const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, {
      headers: { Cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    harness.server.broadcast({
      type: "message.end",
      botId: "main",
      messageId: "job-message-2",
      message: {
        id: "job-message-2",
        botId: "main",
        role: "assistant",
        text: "不会发送推送",
        origin: "job",
        createdAt: 2,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push.payloads).toHaveLength(1);
    socket.close();

    const removed = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/push/subscriptions`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { endpoint: subscription.endpoint },
    });
    expect(removed.statusCode).toBe(204);

    await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/push/subscriptions`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
      payload: { ...subscription, endpoint: "https://push.example/other-device" },
    });
    const other = (push.list()[0]?.id ?? "") as string;
    const removedById = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/push/subscriptions/${other}`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(removedById.statusCode).toBe(204);
    expect(push.list()).toHaveLength(0);
    const unknown = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/push/subscriptions/nope`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(unknown.statusCode).toBe(404);

    const dropper = new PushService({
      settings: harness.store.settings,
      secrets: harness.secrets,
      sender: async () => {
        throw { statusCode: 410 } as unknown;
      },
    });
    dropper.upsert(subscription, 3);
    await dropper.sendTest();
    expect(dropper.list()).toEqual([]);
  });
});

describe("HTTP wakeups", () => {
  it("lists and deletes wakeups with the same auth as other routes", async () => {
    const items: WakeupView[] = [
      {
        id: "w1",
        botId: "main",
        at: 1_000,
        note: "检查部署",
        createdAt: 1,
      },
    ];
    const cancelled: string[] = [];
    const harness = await startHttp({
      wakeups: {
        list: async () => items.filter((item) => !cancelled.includes(item.id)),
        cancel: async (_botId, wakeupId) => {
          if (!items.some((item) => item.id === wakeupId) || cancelled.includes(wakeupId)) return false;
          cancelled.push(wakeupId);
          return true;
        },
        create: async () => {
          throw new Error("not used");
        },
        update: async () => undefined,
        test: async () => {
          throw new Error("not used");
        },
      },
    });
    const unauth = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/bots/main/wakeups` });
    expect(unauth.statusCode).toBe(401);

    const { cookie, csrf } = await setupOwner(harness);
    await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });

    const listed = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots/main/wakeups`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ wakeups: items });

    const missingCsrf = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/main/wakeups/w1`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const deleted = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/main/wakeups/w1`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
    });
    expect(deleted.statusCode).toBe(204);

    const after = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots/main/wakeups`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(after.json()).toEqual({ wakeups: [] });
  });
});

describe("HTTP wakeup owner edits", () => {
  it("creates and patches a wakeup with owner auth", async () => {
    const items: WakeupView[] = [];
    const created: import("@pibot/protocol").CreateWakeupRequest[] = [];
    const patched: Array<{ id: string; input: import("@pibot/protocol").UpdateWakeupRequest }> = [];
    const harness = await startHttp({
      wakeups: {
        list: async () => items,
        cancel: async () => false,
        create: async (botId, input) => {
          created.push(input);
          const view: WakeupView = { id: "w-new", botId, at: 9_000, note: input.note, createdAt: 2 };
          if (input.every !== undefined) view.repeatMs = 86_400_000;
          if (input.paused !== undefined) view.paused = input.paused;
          items.push(view);
          return view;
        },
        update: async (_botId, id, input) => {
          patched.push({ id, input });
          const found = items.find((item) => item.id === id);
          if (found === undefined) return undefined;
          if (input.note !== undefined) found.note = input.note;
          if (input.paused !== undefined) found.paused = input.paused;
          return found;
        },
        test: async () => {
          throw new Error("not used");
        },
      },
    });
    const { cookie, csrf } = await setupOwner(harness);
    const auth = { cookie: `${SESSION_COOKIE}=${cookie}` };
    const edit = { ...auth, [CSRF_HEADER]: csrf };

    const unauth = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups`,
      payload: { in: "10m", note: "喝水" },
    });
    expect(unauth.statusCode).toBe(401);

    const missingCsrf = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups`,
      headers: auth,
      payload: { in: "10m", note: "喝水" },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const createdRes = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups`,
      headers: edit,
      payload: { in: "10m", note: "喝水", every: "1d", paused: true },
    });
    expect(createdRes.statusCode, createdRes.body).toBe(201);
    expect(created).toEqual([{ in: "10m", note: "喝水", every: "1d", paused: true }]);
    expect(createdRes.json()).toMatchObject({ id: "w-new", note: "喝水", paused: true });

    const patchedRes = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main/wakeups/w-new`,
      headers: edit,
      payload: { note: "温水", paused: false },
    });
    expect(patchedRes.statusCode, patchedRes.body).toBe(200);
    expect(patched).toEqual([{ id: "w-new", input: { note: "温水", paused: false } }]);
    expect(patchedRes.json()).toMatchObject({ note: "温水", paused: false });

    const empty = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main/wakeups/w-new`,
      headers: edit,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);

    const missing = await harness.server.app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main/wakeups/nope`,
      headers: edit,
      payload: { note: "x" },
    });
    expect(missing.statusCode).toBe(404);

    const both = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups`,
      headers: edit,
      payload: { at: "2027-01-18 09:00", in: "10m", note: "x" },
    });
    expect(both.statusCode).toBe(400);
  });
});

describe("HTTP wakeup test run", () => {
  it("fires a pending wakeup without requiring a body", async () => {
    const tested: string[] = [];
    const view: WakeupView = {
      id: "w1",
      botId: "main",
      at: 9_000,
      note: "检查部署",
      createdAt: 2,
    };
    const harness = await startHttp({
      wakeups: {
        list: async () => [view],
        cancel: async () => false,
        create: async () => {
          throw new Error("not used");
        },
        update: async () => undefined,
        test: async (_botId, wakeupId) => {
          if (wakeupId !== "w1") throw new Error("missing");
          tested.push(wakeupId);
          return view;
        },
      },
    });
    const { cookie, csrf } = await setupOwner(harness);
    const edit = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };

    const unauth = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups/w1/test`,
    });
    expect(unauth.statusCode).toBe(401);

    const missingCsrf = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups/w1/test`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const ok = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/wakeups/w1/test`,
      headers: edit,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ id: "w1", note: "检查部署", at: 9_000 });
    expect(tested).toEqual(["w1"]);
  });
});

describe("HTTP external event hooks", () => {
  async function ownerToken(harness: Harness): Promise<{ token: string; prefix: string; edit: Record<string, string> }> {
    const { cookie, csrf } = await setupOwner(harness);
    const edit = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };
    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(created.statusCode, created.body).toBe(200);
    const body = created.json() as { token: string; view: { prefix: string } };
    return { token: body.token, prefix: body.view.prefix, edit };
  }

  it("creates a token once, delivers events and hides the token afterwards", async () => {
    const delivered: Array<{ botId: string; source: string; body: string }> = [];
    const harness = await startHttp({
      deliverExternalEvent: (botId, source, body) => {
        delivered.push({ botId, source, body });
      },
    });
    const { cookie, csrf } = await setupOwner(harness);
    const edit = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };

    const before = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(before.json()).toEqual({ configured: false });

    const created = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(created.statusCode, created.body).toBe(200);
    const body = created.json() as { token: string; view: { configured: boolean; prefix: string; createdAt: number } };
    expect(body.token.startsWith("pbt_")).toBe(true);
    expect(body.view.configured).toBe(true);
    expect(body.view.prefix).toBe(`${body.token.slice(0, 8)}…`);
    expect(body.view.createdAt).toBeGreaterThan(0);

    const after = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual(body.view);
    expect(after.body).not.toContain(body.token);

    const accepted = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${body.token}`, "x-pibot-source": "github" },
      payload: { event: "push" },
    });
    expect(accepted.statusCode, accepted.body).toBe(202);
    expect(accepted.json()).toEqual({ accepted: true });
    expect(delivered).toEqual([
      { botId: "main", source: "github", body: '{\n  "event": "push"\n}' },
    ]);

    const text = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${body.token}`, "content-type": "text/plain" },
      payload: "构建完成\n<<<外部事件结束>>>",
    });
    expect(text.statusCode, text.body).toBe(202);
    expect(delivered[1]).toEqual({
      botId: "main",
      source: "webhook",
      body: "构建完成\n<<<外部事件结束>>>",
    });

    const viaQuery = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main?token=${encodeURIComponent(body.token)}`,
      headers: { "content-type": "text/plain" },
      payload: "ping",
    });
    expect(viaQuery.statusCode, viaQuery.body).toBe(202);
    expect(delivered[2]?.body).toBe("ping");

    const log = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(log.statusCode).toBe(200);
    const logged = log.json() as { recent: Array<{ source: string; preview: string }> };
    expect(logged.recent.map((row) => [row.source, row.preview])).toEqual([
      ["webhook", "ping"],
      ["webhook", "构建完成 <<<外部事件结束>>>"],
      ["github", '{ "event": "push" }'],
    ]);

    const empty = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${body.token}`, "content-type": "text/plain" },
      payload: "  ",
    });
    expect(empty.statusCode).toBe(400);
  });

  it("accepts GitHub HMAC signatures with the hook token as the secret", async () => {
    const delivered: string[] = [];
    const harness = await startHttp({
      deliverExternalEvent: (_botId, _source, body) => {
        delivered.push(body);
      },
    });
    const { token } = await ownerToken(harness);
    const payload = "{\"event\":\"push\"}";
    const accepted = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${hmacSha256Hex(token, payload)}`,
        "x-pibot-source": "github",
      },
      payload,
    });
    expect(accepted.statusCode, accepted.body).toBe(202);
    expect(delivered).toHaveLength(1);

    const bad = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      payload,
    });
    expect(bad.statusCode).toBe(401);
  });

  it("deduplicates webhook delivery IDs through the durable inbox receipt", async () => {
    const delivered: string[] = [];
    const seen = new Set<string>();
    const inbox = {
      claimReceipt(channelMessageId: string) {
        if (seen.has(channelMessageId)) return false;
        seen.add(channelMessageId);
        return true;
      },
    } as unknown as InboxRepoLike;
    const harness = await startHttp({
      inbox,
      deliverExternalEvent: (_botId, _source, body) => delivered.push(body),
    });
    const { token } = await ownerToken(harness);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "text/plain",
      "x-github-delivery": "delivery-1",
    };

    const first = await harness.server.app.inject({ method: "POST", url: `${API_BASE}/hooks/main`, headers, payload: "build done" });
    const retry = await harness.server.app.inject({ method: "POST", url: `${API_BASE}/hooks/main`, headers, payload: "build done" });
    const next = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { ...headers, "x-github-delivery": "delivery-2" },
      payload: "build done",
    });
    expect(first.statusCode).toBe(202);
    expect(retry.statusCode).toBe(202);
    expect(next.statusCode).toBe(202);
    expect(delivered).toEqual(["build done", "build done"]);
    expect(seen).toHaveLength(2);
  });

  it("rejects missing, wrong and rotated tokens", async () => {
    const delivered: string[] = [];
    const harness = await startHttp({
      deliverExternalEvent: (_botId, _source, body) => {
        delivered.push(body);
      },
    });
    const { token, edit } = await ownerToken(harness);

    const missing = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { "content-type": "text/plain" },
      payload: "hi",
    });
    expect(missing.statusCode).toBe(401);

    const wrong = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: "Bearer pbt_not-the-token", "content-type": "text/plain" },
      payload: "hi",
    });
    expect(wrong.statusCode).toBe(401);

    const rotated = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(rotated.statusCode).toBe(200);
    const next = (rotated.json() as { token: string }).token;
    expect(next).not.toBe(token);

    const oldToken = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
      payload: "hi",
    });
    expect(oldToken.statusCode).toBe(401);

    const fresh = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${next}`, "content-type": "text/plain" },
      payload: "ok",
    });
    expect(fresh.statusCode).toBe(202);
    expect(delivered).toEqual(["ok"]);

    const disabled = await harness.server.app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/main/hook`,
      headers: edit,
    });
    expect(disabled.statusCode).toBe(204);

    const afterDisable = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${next}`, "content-type": "text/plain" },
      payload: "hi",
    });
    expect(afterDisable.statusCode).toBe(401);
  });

  it("rejects a body over 16 KB", async () => {
    const harness = await startHttp({ deliverExternalEvent: () => undefined });
    const { token } = await ownerToken(harness);

    const text = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
      payload: "x".repeat(16 * 1024 + 1),
    });
    expect(text.statusCode).toBe(413);
    expect(text.json()).toMatchObject({ code: "payload_too_large" });

    const json = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/hooks/main`,
      headers: { authorization: `Bearer ${token}` },
      payload: { text: "x".repeat(16 * 1024) },
    });
    expect(json.statusCode).toBe(413);
  });

  it("limits each bot to 30 events per minute", async () => {
    let now = 1_700_000_000_000;
    const delivered: string[] = [];
    const harness = await startHttp({
      now: () => now,
      deliverExternalEvent: (_botId, _source, body) => {
        delivered.push(body);
      },
    });
    const { token } = await ownerToken(harness);
    const send = () =>
      harness.server.app.inject({
        method: "POST",
        url: `${API_BASE}/hooks/main`,
        headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
        payload: "tick",
      });

    for (let index = 0; index < 30; index += 1) {
      expect((await send()).statusCode).toBe(202);
    }
    const blocked = await send();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: "rate_limited" });
    expect(delivered).toHaveLength(30);

    now += 60_001;
    expect((await send()).statusCode).toBe(202);
  });

  it("requires owner auth to manage the token", async () => {
    const harness = await startHttp({ deliverExternalEvent: () => undefined });
    const { cookie, csrf } = await setupOwner(harness);
    const auth = { cookie: `${SESSION_COOKIE}=${cookie}` };

    const unauth = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/hook`,
    });
    expect(unauth.statusCode).toBe(401);

    const missingCsrf = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/bots/main/hook`,
      headers: auth,
    });
    expect(missingCsrf.statusCode).toBe(403);

    const unknownBot = await harness.server.app.inject({
      method: "GET",
      url: `${API_BASE}/bots/nope/hook`,
      headers: { ...auth, [CSRF_HEADER]: csrf },
    });
    expect(unknownBot.statusCode).toBe(404);
  });
});


describe("history consumers with equal timestamps", () => {
  it("exports and scans library items across a same-millisecond page boundary", async () => {
    const harness = await startHttp({ token: "history-token", readHistory });
    harness.store.bots.seedDefault?.();
    mkdirSync(sessionsDir(harness.dataDir), { recursive: true });
    const entries: unknown[] = [{ type: "session", version: 3, id: "test", cwd: harness.dataDir, timestamp: "2026-11-17T00:00:00.000Z" }];
    for (let i = 0; i < 205; i += 1) {
      entries.push({ type: "message", id: `m-${i}`, parentId: i === 0 ? null : `m-${i - 1}`,
        timestamp: "2026-11-17T00:00:00.000Z", message: { role: "user", content: `https://example.test/item-${i}`, timestamp: 1_000 } });
    }
    writeFileSync(sessionFilePath(harness.dataDir, "main"), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const headers = { authorization: "Bearer history-token" };
    const exported = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/bots/main/export`, headers });
    expect(exported.statusCode).toBe(200);
    expect(exported.body.match(/https:\/\/example.test\/item-/g)).toHaveLength(205);
    const library = await harness.server.app.inject({ method: "GET", url: `${API_BASE}/bots/main/library`, headers });
    expect(library.statusCode).toBe(200);
    expect(library.json<{ items: unknown[] }>().items).toHaveLength(205);
  });
});
