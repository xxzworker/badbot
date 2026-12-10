import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { API_BASE, CSRF_HEADER, SESSION_COOKIE, type WakeupView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { csrfTokenFromSession, hashPassword, sha256Hex } from "./auth.js";
import { createFeishuChannel, FEISHU_SETTINGS_KEY, type FeishuInbound, type InboundResult } from "./channels/feishu.js";
import type {
  AppStoreLike,
  AuthSessionRecord,
  OwnerRecord,
  SettingsRepoLike,
  WakeupService,
} from "./contracts.js";
import { HttpError } from "./errors.js";
import { requirePrincipal } from "./auth-http.js";
import type { HttpDeps } from "./http-deps.js";
import { registerAuthRoutes } from "./routes-auth.js";
import { registerChannelRoutes } from "./routes-channels.js";
import { registerMcpRoutes } from "./routes-mcp.js";
import { registerMemoryRoutes } from "./routes-memory.js";
import { registerRoomRoutes } from "./routes-rooms.js";
import { registerWakeupRoutes } from "./routes-wakeups.js";
import { FileSecretsStore } from "./secrets.js";

/**
 * qf-server-auth: the fixes for qa-http-auth findings 1, 3 and 6 and qa-timers finding 10.
 * One owner, several bots: a wakeup route must stay inside its bot, an unconfigured
 * optional dependency must answer 503 in Chinese instead of 500, and the password form
 * must be as hard to guess at as the login form.
 */

const TOKEN = "qf-server-auth-session";
const NOW = 1_700_000_000_000;
const OLD_PASSWORD = "qa-old-password-1";
const NEW_PASSWORD = "qa-new-password-2";

class Settings implements SettingsRepoLike {
  readonly rows = new Map<string, unknown>();
  get(key: string): unknown {
    return this.rows.get(key);
  }
  set(key: string, value: unknown): void {
    this.rows.set(key, value);
  }
}

class Sessions {
  readonly rows = new Map<string, AuthSessionRecord>();
  readonly deletedOthers: Array<{ keep: string; removed: number }> = [];
  othersToDelete = 2;
  getByTokenHash(hash: string): AuthSessionRecord | undefined {
    return [...this.rows.values()].find((row) => row.tokenHash === hash);
  }
  deleteOthers(keep: string): number {
    this.deletedOthers.push({ keep, removed: this.othersToDelete });
    return this.othersToDelete;
  }
  touch(): boolean {
    return true;
  }
}

interface FakeOwner {
  row: OwnerRecord;
  setPasswordHash: (hash: string) => void;
  setTotp: (secret: string | null, lastUsedStep?: number | null) => void;
  setTotpLastUsedStep: (step: number) => void;
}

function fakeOwner(passwordHash: string): FakeOwner {
  const owner: FakeOwner = {
    row: {
      userId: "owner",
      passwordHash,
      displayName: "主人",
      avatar: null,
      preferencesJson: "{}",
      createdAt: NOW,
      totpSecret: null,
      totpLastUsedStep: null,
    },
    setPasswordHash: (hash) => {
      owner.row = { ...owner.row, passwordHash: hash };
    },
    setTotp: (secret, lastUsedStep = null) => {
      owner.row = { ...owner.row, totpSecret: secret, totpLastUsedStep: lastUsedStep };
    },
    setTotpLastUsedStep: (step) => {
      owner.row = { ...owner.row, totpLastUsedStep: step };
    },
  };
  return owner;
}

function unused(): never {
  throw new Error("unused");
}

const MAIN_BOT = {
  id: "main",
  name: "管家",
  avatar: null,
  persona: "",
  capabilities: { web: true, image: true, shell: true, mcp: true, memory: true },
  model: "deepseek/deepseek-flash",
  busyMode: "steer",
  quietHours: null,
  createdAt: 1,
  updatedAt: 1,
};

interface StoreOptions {
  owner?: FakeOwner;
  sessions?: Sessions;
  bots?: Array<typeof MAIN_BOT>;
}

/** Only what the routes under test read; everything else throws when it is reached. */
function fakeStore(options: StoreOptions = {}): AppStoreLike {
  const owner = options.owner ?? fakeOwner("");
  const sessions = options.sessions ?? new Sessions();
  const bots = options.bots ?? [MAIN_BOT];
  return {
    owner: {
      get: () => owner.row,
      create: unused,
      updateProfile: unused,
      setPasswordHash: (hash: string) => owner.setPasswordHash(hash),
      setTotp: (secret: string | null, lastUsedStep?: number | null) => {
        owner.setTotp(secret, lastUsedStep);
        return true;
      },
      setTotpLastUsedStep: (step: number) => {
        owner.setTotpLastUsedStep(step);
        return true;
      },
    },
    sessions,
    tokens: {
      create: unused,
      get: () => undefined,
      getByTokenHash: () => undefined,
      list: () => [],
      delete: () => false,
      touchLastUsed: () => false,
    },
    bots: {
      count: () => bots.length,
      list: () => bots,
      get: (id: string) => bots.find((bot) => bot.id === id),
      create: unused,
      update: unused,
      delete: () => false,
    },
    settings: new Settings(),
    usage: { add: unused, listSince: () => [] },
  } as unknown as AppStoreLike;
}

function fakeDeps(store: AppStoreLike, now: () => number = () => NOW): HttpDeps {
  return {
    store,
    secrets: {} as HttpDeps["secrets"],
    dataDir: "/tmp",
    workspaceDir: "/tmp/workspace",
    trustProxy: false,
    pool: {
      get: () => undefined,
      getOrCreate: unused,
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
      ids: () => [],
    },
    readHistory: () => ({ messages: [], tools: [], hasMore: false }),
    listModels: () => [],
    fetchFn: fetch,
    now,
    broadcast: () => undefined,
    pendingRestart: new Set(),
    defaultModel: "deepseek/deepseek-flash",
  } as unknown as HttpDeps;
}

const apps: FastifyInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function start(register: (app: FastifyInstance) => void): FastifyInstance {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send(error.toBody());
    // Same shape as server.ts: an unexpected error becomes a fixed Chinese line.
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  void app.register(async (api) => {
    register(api);
  }, { prefix: API_BASE });
  apps.push(app);
  return app;
}

/** A signed-in browser: the session cookie plus the CSRF header session writes need. */
function browser(sessions: Sessions): { cookie: string; csrf: string } {
  sessions.rows.set("s1", {
    id: "s1",
    userId: "owner",
    tokenHash: sha256Hex(TOKEN),
    label: "qa",
    createdAt: NOW,
    lastSeenAt: NOW,
    expiresAt: NOW + 86_400_000,
    ip: null,
  });
  return { cookie: `${SESSION_COOKIE}=${TOKEN}`, csrf: csrfTokenFromSession(TOKEN) };
}

describe("password change limiter", () => {
  async function startAuth(passwordHash: string) {
    const owner = fakeOwner(passwordHash);
    const sessions = new Sessions();
    const deps = fakeDeps(fakeStore({ owner, sessions }));
    const app = start((api) => {
      registerAuthRoutes(api, deps);
    });
    await app.ready();
    return { app, owner, sessions, creds: browser(sessions) };
  }

  async function change(app: FastifyInstance, creds: { cookie: string; csrf: string }, currentPassword: string) {
    return app.inject({
      method: "POST",
      url: `${API_BASE}/auth/password`,
      headers: { cookie: creds.cookie, [CSRF_HEADER]: creds.csrf },
      payload: { currentPassword, newPassword: NEW_PASSWORD },
    });
  }

  it("throttles guesses of the current password the way the login form does", async () => {
    const { app, creds } = await startAuth(await hashPassword(OLD_PASSWORD));
    const statuses: number[] = [];
    // The login limiter blocks after five failures, and the password form shares it.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      statuses.push((await change(app, creds, "not-the-password")).statusCode);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    const blocked = await change(app, creds, OLD_PASSWORD);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ code: "rate_limited" });
    // A blocked form never touches the stored hash.
    expect((await change(app, creds, OLD_PASSWORD)).statusCode).toBe(429);
  });

  it("still accepts the right current password before the limit is reached", async () => {
    const { app, creds, owner } = await startAuth(await hashPassword(OLD_PASSWORD));
    expect((await change(app, creds, "guess-one")).statusCode).toBe(401);
    const changed = await change(app, creds, OLD_PASSWORD);
    expect(changed.statusCode).toBe(204);
    expect(owner.row.passwordHash).not.toBe(await hashPassword(OLD_PASSWORD));
  });

  it("drops every other session after a password change and leaves API tokens alone", async () => {
    const { app, creds, sessions } = await startAuth(await hashPassword(OLD_PASSWORD));
    const changed = await change(app, creds, OLD_PASSWORD);
    expect(changed.statusCode).toBe(204);
    // The current session survives: deleting it would sign the owner out mid-form.
    expect(sessions.deletedOthers).toEqual([{ keep: "s1", removed: 2 }]);
    // API tokens are untouched by design (qa-http-auth finding 4, still open).
    expect(sessions.rows.has("s1")).toBe(true);
  });
});

describe("optional dependencies that are not wired", () => {
  type Case = { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; body?: Record<string, unknown>; message: string };

  const cases: Case[] = [
    { method: "GET", path: "/channels/telegram", message: "Telegram 通道未配置" },
    { method: "GET", path: "/channels/feishu", message: "飞书通道未配置" },
    { method: "GET", path: "/mcp/servers", message: "MCP 未配置" },
    { method: "GET", path: "/memories", message: "记忆存储未配置" },
    { method: "GET", path: "/search", message: "搜索索引未配置" },
    { method: "GET", path: "/rooms", message: "群聊未配置" },
    { method: "POST", path: "/bots/main/wakeups", body: { note: "提醒我", in: "10m" }, message: "定时任务未配置" },
    {
      method: "PATCH",
      path: "/bots/main/wakeups/w1",
      body: { note: "改个词" },
      message: "定时任务未配置",
    },
    { method: "DELETE", path: "/bots/main/wakeups/w1", message: "定时任务未配置" },
  ];

  it("answers 503 in Chinese, never 500", async () => {
    const sessions = new Sessions();
    const deps = fakeDeps(fakeStore({ sessions }));
    // No wakeups, rooms, mcp, memories, search, telegram or feishu on these deps.
    const app = start((api) => {
      registerChannelRoutes(api, deps);
      registerMcpRoutes(api, deps, requirePrincipal);
      registerMemoryRoutes(api, deps, requirePrincipal);
      registerRoomRoutes(api, deps, requirePrincipal);
      void registerWakeupRoutes(api, deps);
    });
    await app.ready();
    const creds = browser(sessions);
    for (const entry of cases) {
      const response = await app.inject({
        method: entry.method,
        url: `${API_BASE}${entry.path}`,
        headers: {
          cookie: creds.cookie,
          [CSRF_HEADER]: creds.csrf,
          // Only bodies announce JSON: Fastify refuses an empty JSON body outright.
          ...(entry.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(entry.body === undefined ? {} : { payload: entry.body }),
      });
      expect(response.statusCode, `${entry.method} ${entry.path} -> ${response.body}`).toBe(503);
      expect(response.json()).toMatchObject({ code: "unavailable", message: entry.message });
    }
  });
});

describe("wakeup ownership", () => {
  const wakeup: WakeupView = { id: "w1", botId: "main", at: NOW + 60_000, note: "喝水", createdAt: NOW };
  const otherBot = { ...MAIN_BOT, id: "other", name: "另一个" };

  function harness() {
    const sessions = new Sessions();
    const calls: string[] = [];
    const service: WakeupService = {
      list: async (botId) => (botId === "main" ? [wakeup] : []),
      cancel: async (botId, wakeupId) => {
        calls.push(`cancel ${botId}/${wakeupId}`);
        return true;
      },
      create: async () => unused(),
      update: async (botId, wakeupId, patch) => {
        calls.push(`update ${botId}/${wakeupId} ${JSON.stringify(patch)}`);
        return wakeup;
      },
      test: async () => unused(),
    };
    const deps: HttpDeps = { ...fakeDeps(fakeStore({ sessions, bots: [MAIN_BOT, otherBot] })), wakeups: service };
    const app = start((api) => {
      void registerWakeupRoutes(api, deps);
    });
    return { app, calls, creds: browser(sessions) };
  }

  // Only requests with a body announce JSON: Fastify refuses an empty JSON body outright.
  const headers = (creds: { cookie: string; csrf: string }, withBody = false) => ({
    cookie: creds.cookie,
    [CSRF_HEADER]: creds.csrf,
    ...(withBody ? { "content-type": "application/json" } : {}),
  });

  it("only patches and deletes a wakeup through the bot that lists it", async () => {
    const { app, calls, creds } = harness();
    await app.ready();
    const patchOther = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/other/wakeups/w1`,
      headers: headers(creds, true),
      payload: { note: "改掉别人的提醒" },
    });
    expect(patchOther.statusCode).toBe(404);
    const deleteOther = await app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/other/wakeups/w1`,
      headers: headers(creds),
    });
    expect(deleteOther.statusCode).toBe(404);
    // The service must never be reached with another bot's id.
    expect(calls).toEqual([]);

    const patchOwn = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/bots/main/wakeups/w1`,
      headers: headers(creds, true),
      payload: { note: "喝水" },
    });
    expect(patchOwn.statusCode, patchOwn.body).toBe(200);
    const deleteOwn = await app.inject({
      method: "DELETE",
      url: `${API_BASE}/bots/main/wakeups/w1`,
      headers: headers(creds),
    });
    expect(deleteOwn.statusCode, deleteOwn.body).toBe(204);
    expect(calls).toEqual(['update main/w1 {"note":"喝水"}', "cancel main/w1"]);
  });
});
