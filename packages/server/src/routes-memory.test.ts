import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { readNoteBody, writeNoteBody } from "@pibot/core";
import {
  API_BASE,
  CSRF_HEADER,
  MEMORY_BOT_MAX_CHARS,
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_USER_MAX_CHARS,
  SESSION_COOKIE,
  type BotConfigView,
  type MemoryScope,
  type MemoryView,
  type SearchHit,
} from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { csrfTokenFromSession, sha256Hex } from "./auth.js";
import type {
  AppStoreLike,
  AuthSessionRecord,
  AuthSessionsRepoLike,
  BotSessionLike,
  MemoriesRepoLike,
  NewMemoryLike,
  SearchIndexLike,
} from "./contracts.js";
import { HttpError } from "./errors.js";
import { requirePrincipal, type HttpDeps } from "./routes.js";
import { registerMemoryRoutes } from "./routes-memory.js";

const TOKEN = "memory-session-token";
const NOW = 1_700_000_000_000;

class MemoryWriteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

class FakeMemories implements MemoriesRepoLike {
  readonly rows = new Map<string, MemoryView>();
  private seq = 0;

  list(botId?: string): MemoryView[] {
    const all = [...this.rows.values()];
    if (botId === undefined) return all;
    return all.filter((row) => row.scope === "user" || row.botId === botId);
  }

  get(id: string): MemoryView | undefined {
    return this.rows.get(id);
  }

  usage() {
    const botChars: Record<string, number> = {};
    let userChars = 0;
    for (const row of this.rows.values()) {
      if (row.kind === "journal") continue;
      if (row.scope === "user") {
        userChars += row.text.length;
        continue;
      }
      if (row.botId !== null) botChars[row.botId] = (botChars[row.botId] ?? 0) + row.text.length;
    }
    return { userChars, userMax: MEMORY_USER_MAX_CHARS, botChars, botMax: MEMORY_BOT_MAX_CHARS };
  }

  create(input: NewMemoryLike): MemoryView {
    const text = input.text.trim();
    if (text === "" || text.length > MEMORY_ENTRY_MAX_CHARS) {
      throw new MemoryWriteError("validation", "单条记忆无效");
    }
    const usage = this.usage();
    if (input.scope === "user" && usage.userChars + text.length > MEMORY_USER_MAX_CHARS) {
      throw new MemoryWriteError("memory_full", "关于你的记忆已满");
    }
    if (input.scope === "bot") {
      const botId = input.botId ?? "";
      const current = usage.botChars[botId] ?? 0;
      if (current + text.length > MEMORY_BOT_MAX_CHARS) {
        throw new MemoryWriteError("memory_full", "本助手的记忆已满");
      }
    }
    this.seq += 1;
    const row: MemoryView = {
      id: `mem-${String(this.seq)}`,
      scope: input.scope,
      botId: input.scope === "user" ? null : (input.botId ?? null),
      text,
      createdAt: input.createdAt ?? NOW,
      updatedAt: input.createdAt ?? NOW,
      kind: input.kind ?? "note",
      authorBotId: input.scope === "user" ? (input.authorBotId ?? null) : null,
    };
    this.rows.set(row.id, row);
    return row;
  }

  update(id: string, text: string, updatedAt?: number): MemoryView | undefined {
    const existing = this.rows.get(id);
    if (existing === undefined) return undefined;
    const next: MemoryView = { ...existing, text: text.trim(), updatedAt: updatedAt ?? NOW };
    this.rows.set(id, next);
    return next;
  }

  delete(id: string): boolean {
    return this.rows.delete(id);
  }

  saveNotes(scope: MemoryScope, botId: string | null, remove: readonly string[], add: readonly string[], now = NOW): void {
    const before = new Map(this.rows);
    try {
      for (const id of remove) {
        const row = this.rows.get(id);
        if (row?.kind === "note" && row.scope === scope && row.botId === botId) this.rows.delete(id);
      }
      add.forEach((text, index) => this.create({ scope, botId, text, createdAt: now + index }));
    } catch (error) {
      this.rows.clear();
      for (const [id, row] of before) this.rows.set(id, row);
      throw error;
    }
  }
}

class FakeSearch implements SearchIndexLike {
  hits: SearchHit[] = [];
  lastQuery = "";
  lastOptions: { botId?: string; chat?: { botId: string } | { roomId: string }; limit?: number } | undefined;
  search(
    query: string,
    options?: { botId?: string; chat?: { botId: string } | { roomId: string }; limit?: number },
  ): SearchHit[] {
    this.lastQuery = query;
    this.lastOptions = options;
    return this.hits;
  }
  preview(): undefined {
    return undefined;
  }
}

class FakeSessions implements AuthSessionsRepoLike {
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
    this.rows.set(id, { ...row, lastSeenAt, expiresAt, ip: ip !== undefined ? ip : row.ip });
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
}

function unused(): never {
  throw new Error("unused");
}

const MAIN_BOT: BotConfigView = {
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

function makeStore(memories: FakeMemories, search: FakeSearch, sessions: FakeSessions): AppStoreLike {
  return {
    owner: {
      get: () => undefined,
      create: unused,
      updateProfile: unused,
      setPasswordHash: unused,
      setTotp: unused,
      setTotpLastUsedStep: unused,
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
      count: () => 1,
      list: () => [MAIN_BOT],
      get: (id) => (id === "main" ? MAIN_BOT : undefined),
      create: unused,
      update: unused,
      delete: () => false,
    },
    settings: { get: () => undefined, set: () => undefined },
    usage: { add: unused, listSince: () => [] },
    memories,
    search,
  };
}

function makeDeps(store: AppStoreLike): HttpDeps {
  return {
    store,
    secrets: {} as HttpDeps["secrets"],
    dataDir: "/tmp",
    trustProxy: false,
    pool: {
      get: () => undefined,
      getOrCreate: unused,
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    },
    readHistory: () => ({ messages: [], tools: [], hasMore: false }),
    listModels: () => [],
    fetchFn: fetch,
    now: () => NOW,
    broadcast: () => undefined,
    pendingRestart: new Set(),
    defaultModel: "deepseek/deepseek-flash",
  };
}

const apps: FastifyInstance[] = [];

async function start(store: AppStoreLike): Promise<FastifyInstance> {
  const deps = makeDeps(store);
  return startWithDeps(deps);
}

async function startWithDeps(deps: HttpDeps): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send(error.toBody());
    }
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  await app.register(
    async (api) => {
      registerMemoryRoutes(api, deps, requirePrincipal);
    },
    { prefix: API_BASE },
  );
  apps.push(app);
  return app;
}

interface FakeSessionRuntime {
  botId: string;
  running: boolean;
}

function makeFakePool(initialBots: Record<string, { running: boolean }>) {
  const disposed: string[] = [];
  const created: string[] = [];
  const runtimes = new Map<string, FakeSessionRuntime>();

  for (const [botId, state] of Object.entries(initialBots)) {
    runtimes.set(botId, { botId, running: state.running });
  }

  const pool = {
    get: (botId: string) => {
      const r = runtimes.get(botId);
      if (!r) return undefined;
      return {
        botId,
        session: {} as unknown as BotSessionLike,
        busyState: () => ({ running: r.running, activeJobs: 0, compacting: false }),
      };
    },
    getOrCreate: async (botId: string) => {
      created.push(botId);
      const existing = runtimes.get(botId) ?? { botId, running: false };
      runtimes.set(botId, existing);
      return {
        botId,
        session: {} as unknown as BotSessionLike,
        busyState: () => ({ running: existing.running, activeJobs: 0, compacting: false }),
      };
    },
    dispose: async (botId: string) => {
      disposed.push(botId);
      runtimes.delete(botId);
    },
    subscribe: () => () => undefined,
    disposeAll: async () => undefined,
    ids: () => [...runtimes.keys()],
  };

  return { pool, disposed, created, runtimes };
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

function signedCookie(): { cookie: string; csrf: string; sessions: FakeSessions } {
  const sessions = new FakeSessions();
  sessions.create({
    id: "s1",
    tokenHash: sha256Hex(TOKEN),
    label: "test",
    createdAt: NOW,
    lastSeenAt: NOW,
    expiresAt: NOW + 86_400_000,
  });
  return {
    cookie: `${SESSION_COOKIE}=${TOKEN}`,
    csrf: csrfTokenFromSession(TOKEN),
    sessions,
  };
}

describe("memory and search HTTP", () => {
  it("returns 401 without a session", async () => {
    const app = await start(makeStore(new FakeMemories(), new FakeSearch(), new FakeSessions()));
    const response = await app.inject({ method: "GET", url: `${API_BASE}/memories` });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: "unauthorized" });
  });

  it("returns 403 without CSRF on mutating requests", async () => {
    const { cookie, sessions } = signedCookie();
    const app = await start(makeStore(new FakeMemories(), new FakeSearch(), sessions));
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: { cookie },
      payload: { scope: "user", text: "我叫老陈" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "csrf" });
  });

  it("lists, creates, patches and deletes memories", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const app = await start(makeStore(memories, new FakeSearch(), sessions));
    const headers = { cookie, [CSRF_HEADER]: csrf };

    const created = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers,
      payload: { scope: "user", text: "我叫老陈" },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as MemoryView;
    expect(body).toMatchObject({ scope: "user", botId: null, text: "我叫老陈" });

    const listed = await app.inject({ method: "GET", url: `${API_BASE}/memories`, headers: { cookie } });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { memories: MemoryView[] }).memories).toHaveLength(1);

    const patched = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/memories/${body.id}`,
      headers,
      payload: { text: "叫我老陈" },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as MemoryView).text).toBe("叫我老陈");

    const deleted = await app.inject({
      method: "DELETE",
      url: `${API_BASE}/memories/${body.id}`,
      headers,
    });
    expect(deleted.statusCode).toBe(204);
    expect(memories.get(body.id)).toBeUndefined();
  });

  it("returns 409 memory_full when over budget", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const chunk = "字".repeat(MEMORY_ENTRY_MAX_CHARS);
    const n = Math.floor(MEMORY_USER_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS);
    for (let i = 0; i < n; i += 1) {
      memories.create({ scope: "user", text: chunk });
    }
    const remaining = MEMORY_USER_MAX_CHARS - n * MEMORY_ENTRY_MAX_CHARS;
    if (remaining > 0) {
      memories.create({ scope: "user", text: "字".repeat(remaining) });
    }
    const app = await start(makeStore(memories, new FakeSearch(), sessions));
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: { cookie, [CSRF_HEADER]: csrf },
      payload: { scope: "user", text: "再加一条" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "memory_full" });
  });

  it("saves a notebook in one go and changes nothing when it does not fit", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const kept = memories.create({ scope: "user", text: "[偏好] 回答简短" });
    const old = memories.create({ scope: "user", text: "[人物] 叫我小陈" });
    const app = await start(makeStore(memories, new FakeSearch(), sessions));
    const headers = { cookie, [CSRF_HEADER]: csrf };

    const saved = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories/batch`,
      headers,
      payload: { scope: "user", remove: [old.id], add: ["[人物] 叫我老陈"] },
    });
    expect(saved.statusCode).toBe(204);
    expect(memories.list().map((row) => row.text)).toEqual([kept.text, "[人物] 叫我老陈"]);

    const full = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories/batch`,
      headers,
      payload: { scope: "user", remove: [kept.id], add: Array.from({ length: 6 }, () => "字".repeat(MEMORY_ENTRY_MAX_CHARS)) },
    });
    expect(full.statusCode).toBe(409);
    expect(full.json()).toMatchObject({ code: "memory_full" });
    expect(memories.list().map((row) => row.text)).toEqual([kept.text, "[人物] 叫我老陈"]);

    const bad = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories/batch`,
      headers,
      payload: { scope: "user", remove: "all", add: [] },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("searches with q and returns hits", async () => {
    const { cookie, sessions } = signedCookie();
    const search = new FakeSearch();
    search.hits = [
      {
        botId: "main",
        messageId: "m1",
        role: "user",
        snippet: "明天下午三点开会",
        highlights: [[2, 6]],
        createdAt: 1,
        archived: false,
      },
    ];
    const app = await start(makeStore(new FakeMemories(), search, sessions));
    const response = await app.inject({
      method: "GET",
      url: `${API_BASE}/search?q=${encodeURIComponent("下午三点")}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(search.lastQuery).toBe("下午三点");
    expect(response.json()).toMatchObject({
      query: "下午三点",
      hits: [{ snippet: "明天下午三点开会", archived: false }],
    });
  });

  it("parses chat scope for search and rejects invalid scopes", async () => {
    const { cookie, sessions } = signedCookie();
    const search = new FakeSearch();
    const app = await start(makeStore(new FakeMemories(), search, sessions));

    const roomRes = await app.inject({
      method: "GET",
      url: `${API_BASE}/search?q=${encodeURIComponent("开会")}&chat=${encodeURIComponent("room:r1")}`,
      headers: { cookie },
    });
    expect(roomRes.statusCode).toBe(200);
    expect(search.lastOptions).toEqual({ chat: { roomId: "r1" } });

    const botRes = await app.inject({
      method: "GET",
      url: `${API_BASE}/search?q=${encodeURIComponent("开会")}&chat=${encodeURIComponent("bot:main")}`,
      headers: { cookie },
    });
    expect(botRes.statusCode).toBe(200);
    expect(search.lastOptions).toEqual({ chat: { botId: "main" } });

    for (const badChat of ["xx", "bot:", "room:", ""]) {
      const badRes = await app.inject({
        method: "GET",
        url: `${API_BASE}/search?q=${encodeURIComponent("开会")}&chat=${encodeURIComponent(badChat)}`,
        headers: { cookie },
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json()).toMatchObject({ code: "validation", message: "搜索范围无效" });
    }
  });

  it("recreates session immediately when owner edits memory while bot is idle", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const store = makeStore(memories, new FakeSearch(), sessions);
    const { pool, disposed, created } = makeFakePool({ main: { running: false } });
    const pendingRestart = new Set<string>();

    const deps: HttpDeps = {
      ...makeDeps(store),
      pool,
      pendingRestart,
    };
    const app = await startWithDeps(deps);
    const headers = { cookie, [CSRF_HEADER]: csrf };

    // 1. Owner creates memory for idle bot
    const createRes = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers,
      payload: { scope: "bot", botId: "main", text: "喜好喝拿铁" },
    });
    expect(createRes.statusCode).toBe(201);
    const createdMem = createRes.json() as MemoryView;
    expect(disposed).toEqual(["main"]);
    expect(created).toEqual(["main"]);
    expect(pendingRestart.has("main")).toBe(false);

    // Reset tracking counters
    disposed.length = 0;
    created.length = 0;

    // 2. Owner updates memory for idle bot
    const patchRes = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/memories/${createdMem.id}`,
      headers,
      payload: { text: "喜好喝燕麦拿铁" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(disposed).toEqual(["main"]);
    expect(created).toEqual(["main"]);
    expect(pendingRestart.has("main")).toBe(false);

    // Reset tracking counters
    disposed.length = 0;
    created.length = 0;

    // 3. Owner deletes memory for idle bot
    const delRes = await app.inject({
      method: "DELETE",
      url: `${API_BASE}/memories/${createdMem.id}`,
      headers,
    });
    expect(delRes.statusCode).toBe(204);
    expect(disposed).toEqual(["main"]);
    expect(created).toEqual(["main"]);
    expect(pendingRestart.has("main")).toBe(false);
  });

  it("defers session refresh into pendingRestart when owner edits memory while bot is running", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const store = makeStore(memories, new FakeSearch(), sessions);
    const { pool, disposed, created } = makeFakePool({ main: { running: true } });
    const pendingRestart = new Set<string>();

    const deps: HttpDeps = {
      ...makeDeps(store),
      pool,
      pendingRestart,
    };
    const app = await startWithDeps(deps);
    const headers = { cookie, [CSRF_HEADER]: csrf };

    // 1. Owner creates memory while bot is running
    const createRes = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers,
      payload: { scope: "bot", botId: "main", text: "在开会" },
    });
    expect(createRes.statusCode).toBe(201);
    const createdMem = createRes.json() as MemoryView;
    expect(disposed).toEqual([]);
    expect(created).toEqual([]);
    expect(pendingRestart.has("main")).toBe(true);

    // Reset pendingRestart to test patch
    pendingRestart.clear();

    // 2. Owner updates memory while bot is running
    const patchRes = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/memories/${createdMem.id}`,
      headers,
      payload: { text: "开会中勿扰" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(disposed).toEqual([]);
    expect(created).toEqual([]);
    expect(pendingRestart.has("main")).toBe(true);

    // Reset pendingRestart to test delete
    pendingRestart.clear();

    // 3. Owner deletes memory while bot is running
    const delRes = await app.inject({
      method: "DELETE",
      url: `${API_BASE}/memories/${createdMem.id}`,
      headers,
    });
    expect(delRes.statusCode).toBe(204);
    expect(disposed).toEqual([]);
    expect(created).toEqual([]);
    expect(pendingRestart.has("main")).toBe(true);
  });

  it("user-scope memory edit refreshes all live bots (idle recreated, running deferred)", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const store = makeStore(memories, new FakeSearch(), sessions);
    // Add extra bot configs to store
    store.bots.list = () => [
      MAIN_BOT,
      { ...MAIN_BOT, id: "coder", name: "Coder" },
      { ...MAIN_BOT, id: "offline", name: "Offline" },
    ];
    store.bots.get = (id) => store.bots.list().find((b) => b.id === id);

    // Live bots in pool: main (idle) and coder (running). offline is not in pool.
    const { pool, disposed, created } = makeFakePool({
      main: { running: false },
      coder: { running: true },
    });
    const pendingRestart = new Set<string>();

    const deps: HttpDeps = {
      ...makeDeps(store),
      pool,
      pendingRestart,
    };
    const app = await startWithDeps(deps);
    const headers = { cookie, [CSRF_HEADER]: csrf };

    const createRes = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers,
      payload: { scope: "user", text: "主人喜欢深色主题" },
    });
    expect(createRes.statusCode).toBe(201);

    // main is idle -> disposed and recreated
    expect(disposed).toContain("main");
    expect(created).toContain("main");
    expect(pendingRestart.has("main")).toBe(false);

    // coder is running -> deferred in pendingRestart
    expect(disposed).not.toContain("coder");
    expect(pendingRestart.has("coder")).toBe(true);

    // offline is not live -> neither disposed nor deferred
    expect(disposed).not.toContain("offline");
    expect(pendingRestart.has("offline")).toBe(false);
  });

  it("bot-scope memory edit only affects that specific bot and leaves other live bots untouched", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const store = makeStore(memories, new FakeSearch(), sessions);
    store.bots.list = () => [
      MAIN_BOT,
      { ...MAIN_BOT, id: "coder", name: "Coder" },
    ];
    store.bots.get = (id) => store.bots.list().find((b) => b.id === id);

    const { pool, disposed, created } = makeFakePool({
      main: { running: false },
      coder: { running: false },
    });
    const pendingRestart = new Set<string>();

    const deps: HttpDeps = {
      ...makeDeps(store),
      pool,
      pendingRestart,
    };
    const app = await startWithDeps(deps);
    const headers = { cookie, [CSRF_HEADER]: csrf };

    const createRes = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers,
      payload: { scope: "bot", botId: "coder", text: "精通 TypeScript" },
    });
    expect(createRes.statusCode).toBe(201);

    // Only coder is disposed and recreated
    expect(disposed).toEqual(["coder"]);
    expect(created).toEqual(["coder"]);
    expect(pendingRestart.size).toBe(0);
  });

  it("shows, saves and drops a bot note's body, and deletes it with its note", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const memories = new FakeMemories();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-note-body-http-"));
    try {
      const app = await startWithDeps({ ...makeDeps(makeStore(memories, new FakeSearch(), sessions)), dataDir });
      const headers = { cookie, [CSRF_HEADER]: csrf };
      const note = memories.create({ scope: "bot", botId: "main", text: "[项目] 官网改版背景" });
      const other = memories.create({ scope: "bot", botId: "main", text: "[项目] 周报格式" });
      const shared = memories.create({ scope: "user", text: "[人物] 叫我老陈" });
      writeNoteBody(dataDir, "main", other.id, "格式");

      const saved = await app.inject({ method: "PUT", url: `${API_BASE}/memories/${note.id}/body`, headers, payload: { body: "第一段\n第二段" } });
      expect(saved.statusCode).toBe(204);
      // Same text, a new updated_at: running sessions see the memory changed.
      expect(memories.get(note.id)).toMatchObject({ text: "[项目] 官网改版背景", updatedAt: NOW });
      const listed = await app.inject({ method: "GET", url: `${API_BASE}/memories?botId=main`, headers: { cookie } });
      const rows = (listed.json() as { memories: MemoryView[] }).memories;
      expect(rows.find((row) => row.id === note.id)?.bodyChars).toBe(7);
      expect(rows.find((row) => row.id === shared.id)).not.toHaveProperty("bodyChars");
      const read = await app.inject({ method: "GET", url: `${API_BASE}/memories/${note.id}/body`, headers: { cookie } });
      expect(read.json()).toEqual({ body: "第一段\n第二段" });

      // Notes about the owner carry no body; a missing note is a 404.
      const onShared = await app.inject({ method: "PUT", url: `${API_BASE}/memories/${shared.id}/body`, headers, payload: { body: "x" } });
      expect(onShared.statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: `${API_BASE}/memories/nope/body`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: "PUT", url: `${API_BASE}/memories/${note.id}/body`, headers, payload: {} })).statusCode).toBe(400);

      const cleared = await app.inject({ method: "PUT", url: `${API_BASE}/memories/${note.id}/body`, headers, payload: { body: "" } });
      expect(cleared.statusCode).toBe(204);
      expect(readNoteBody(dataDir, "main", note.id)).toBeUndefined();

      writeNoteBody(dataDir, "main", note.id, "又写了");
      await app.inject({ method: "DELETE", url: `${API_BASE}/memories/${note.id}`, headers });
      expect(readNoteBody(dataDir, "main", note.id)).toBeUndefined();
      // The 记忆 page taking a line out of the notebook takes its body too.
      await app.inject({ method: "POST", url: `${API_BASE}/memories/batch`, headers, payload: { scope: "bot", botId: "main", remove: [other.id], add: [] } });
      expect(readNoteBody(dataDir, "main", other.id)).toBeUndefined();
      expect(existsSync(join(dataDir, "bots", "main", "notes"))).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
