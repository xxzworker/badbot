import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import {
  API_BASE,
  CSRF_HEADER,
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_USER_MAX_CHARS,
  SESSION_COOKIE,
  type McpServerView,
  type MemoryView,
} from "@pibot/protocol";
import * as core from "@pibot/core";
import { afterEach, describe, expect, it } from "vitest";
import { csrfTokenFromSession, sha256Hex } from "./auth.js";
import type { AppStoreLike, AuthSessionRecord, AuthSessionsRepoLike } from "./contracts.js";
import { HttpError } from "./errors.js";
import { requirePrincipal, type HttpDeps } from "./routes.js";
import { registerMcpRoutes } from "./routes-mcp.js";
import { registerMemoryRoutes } from "./routes-memory.js";
import { registerSkillRoutes } from "./routes-skills.js";

/**
 * qa-memory-mcp: what the memory / skills / MCP endpoints say when a request is wrong.
 * The answer must be a Chinese `{ code, message, fields? }` body; a stack trace or an
 * English SDK string in the response is a finding (reported, not fixed here).
 */

const TOKEN = "qa-memory-mcp-session";
const NOW = 1_700_000_000_000;

class Sessions implements AuthSessionsRepoLike {
  private readonly rows = new Map<string, AuthSessionRecord>();
  constructor() {
    this.rows.set("s1", {
      id: "s1",
      userId: "owner",
      tokenHash: sha256Hex(TOKEN),
      label: "qa",
      createdAt: NOW,
      lastSeenAt: NOW,
      expiresAt: NOW + 86_400_000,
      ip: null,
    });
  }
  create(): AuthSessionRecord {
    throw new Error("unused");
  }
  get(id: string): AuthSessionRecord | undefined {
    return this.rows.get(id);
  }
  getByTokenHash(hash: string): AuthSessionRecord | undefined {
    return [...this.rows.values()].find((row) => row.tokenHash === hash);
  }
  listLive(): AuthSessionRecord[] {
    return [];
  }
  touch(): boolean {
    return true;
  }
  delete(): boolean {
    return false;
  }
  deleteOthers(): number {
    return 0;
  }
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

function unused(): never {
  throw new Error("unused");
}

interface StoreOptions {
  memories?: core.MemoriesRepo | { list: () => never };
  search?: core.SearchIndex;
  skills?: { list: () => unknown; remove: (name: string) => unknown };
  mcp?: unknown;
}

function makeStore(db: ReturnType<typeof core.openDb>, options: StoreOptions = {}): AppStoreLike {
  return {
    owner: { get: () => undefined, create: unused, updateProfile: unused, setPasswordHash: unused },
    sessions: new Sessions(),
    tokens: { create: unused, get: () => undefined, getByTokenHash: () => undefined, list: () => [], delete: () => false, touchLastUsed: () => false },
    bots: {
      count: () => 1,
      list: () => [MAIN_BOT],
      get: (id: string) => (id === "main" ? MAIN_BOT : undefined),
      create: unused,
      update: unused,
      delete: () => false,
    },
    settings: { get: () => undefined, set: () => undefined },
    usage: { add: unused, listSince: () => [] },
    memories: options.memories ?? new core.MemoriesRepo(db),
    search: options.search ?? new core.SearchIndex(db),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
  } as unknown as AppStoreLike;
}

function makeDeps(store: AppStoreLike, skills?: StoreOptions["skills"], mcp?: unknown): HttpDeps {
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
    now: () => NOW,
    broadcast: () => undefined,
    pendingRestart: new Set(),
    defaultModel: "deepseek/deepseek-flash",
    ...(skills === undefined ? {} : { skills: skills as unknown as HttpDeps["skills"] }),
    ...(mcp === undefined ? {} : { mcp: mcp as unknown as HttpDeps["mcp"] }),
  } as unknown as HttpDeps;
}

const apps: FastifyInstance[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function start(deps: HttpDeps): FastifyInstance {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send(error.toBody());
    // Same shape as server.ts: an unexpected error becomes a fixed Chinese line.
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  void app.register(
    async (api) => {
      registerMemoryRoutes(api, deps, requirePrincipal);
      registerSkillRoutes(api, deps);
      registerMcpRoutes(api, deps, requirePrincipal);
    },
    { prefix: API_BASE },
  );
  apps.push(app);
  return app;
}

function headers(): { cookie: string; [CSRF_HEADER]: string } {
  return {
    cookie: `${SESSION_COOKIE}=${TOKEN}`,
    [CSRF_HEADER]: csrfTokenFromSession(TOKEN),
  };
}

function freshDb(): ReturnType<typeof core.openDb> {
  const db = core.openDb(":memory:");
  core.migrate(db);
  cleanups.push(() => {
    if (db.isOpen) db.close();
  });
  return db;
}

/** No English stack, no `Error:` prefix, no file paths from the server. */
function expectChineseError(body: unknown): string {
  const payload = body as { code?: string; message?: string };
  expect(typeof payload.message).toBe("string");
  const message = payload.message ?? "";
  expect(message).not.toMatch(/\bat\s+\w+.*:\d+:\d+/);
  expect(message).not.toContain("Error:");
  expect(message).not.toContain(".ts:");
  expect(message).toMatch(/[\u3400-\u9fff]/);
  return message;
}

describe("HTTP memory: 错误返回是中文", () => {
  it("rejects an overlong entry at the route with a Chinese field message", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "user", text: "长".repeat(MEMORY_ENTRY_MAX_CHARS + 1) },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "validation" });
    expect(expectChineseError(response.json())).toContain(`单条记忆不能超过 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`);
  });

  it("counts characters, so an emoji does not cost two slots", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();
    // 300 characters, 600 UTF-16 units: fixed in qf-mcp-skills issue 13.
    const emoji = "😀".repeat(MEMORY_ENTRY_MAX_CHARS);
    const accepted = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "user", text: emoji },
    });
    expect(accepted.statusCode).toBe(201);

    const over = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "user", text: `${emoji}😀` },
    });
    expect(over.statusCode).toBe(400);
    expect(expectChineseError(over.json())).toContain(`单条记忆不能超过 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`);
  });

  it("rejects a whitespace-only entry and an overlong PATCH with Chinese messages", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();

    const blank = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "user", text: "   " },
    });
    expect(blank.statusCode).toBe(400);
    expect(expectChineseError(blank.json())).toContain("记忆内容不能为空");

    const created = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "user", text: "先记一条" },
    });
    const id = (created.json() as MemoryView).id;

    const blankPatch = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/memories/${id}`,
      headers: headers(),
      payload: { text: "  " },
    });
    expect(blankPatch.statusCode).toBe(400);
    expect(expectChineseError(blankPatch.json())).toContain("记忆内容不能为空");

    const longPatch = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/memories/${id}`,
      headers: headers(),
      payload: { text: "长".repeat(MEMORY_ENTRY_MAX_CHARS + 1) },
    });
    expect(longPatch.statusCode).toBe(400);
    expect(expectChineseError(longPatch.json())).toContain("不能超过");
  });

  it("maps a full shared budget to 409 memory_full, not 500", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();
    const entry = "满".repeat(MEMORY_ENTRY_MAX_CHARS);
    for (let i = 0; i < Math.floor(MEMORY_USER_MAX_CHARS / MEMORY_ENTRY_MAX_CHARS); i += 1) {
      const filled = await app.inject({
        method: "POST",
        url: `${API_BASE}/memories`,
        headers: headers(),
        payload: { scope: "user", text: entry },
      });
      expect(filled.statusCode).toBe(201);
    }

    const overflow = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "user", text: "再来一条" },
    });
    expect(overflow.statusCode).toBe(409);
    expect(overflow.json()).toMatchObject({ code: "memory_full" });
    expect(expectChineseError(overflow.json())).toContain("记忆已满");
  });

  it("answers 404 in Chinese for an unknown memory id", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();
    const missing = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/memories/nope`,
      headers: headers(),
      payload: { text: "x" },
    });
    expect(missing.statusCode).toBe(404);
    expect(expectChineseError(missing.json())).toBe("未找到这条记忆");

    const deleted = await app.inject({
      method: "DELETE",
      url: `${API_BASE}/memories/nope`,
      headers: headers(),
    });
    expect(deleted.statusCode).toBe(404);
    expect(expectChineseError(deleted.json())).toBe("未找到这条记忆");
  });

  it("explains a missing or unknown botId in Chinese", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();

    const noBot = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "bot", text: "x" },
    });
    expect(noBot.statusCode).toBe(400);
    expect(expectChineseError(noBot.json())).toContain("助手记忆需要 botId");

    const unknownBot = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: { scope: "bot", botId: "ghost", text: "x" },
    });
    expect(unknownBot.statusCode).toBe(404);
    expect(expectChineseError(unknownBot.json())).toContain("未找到机器人");
  });

  it("rejects a non-object body with Chinese copy", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/memories`,
      headers: headers(),
      payload: ["not", "an", "object"],
    });
    expect(response.statusCode).toBe(400);
    expect(expectChineseError(response.json())).toContain("请求体必须是 JSON 对象");
  });

  it("turns an unexpected store failure into the generic Chinese 500, without a stack", async () => {
    const db = freshDb();
    const broken = {
      list: () => {
        throw new Error("SQLITE_ERROR: no such column: memories.text");
      },
    };
    const app = start(makeDeps(makeStore(db, { memories: broken })));
    await app.ready();
    const response = await app.inject({ method: "GET", url: `${API_BASE}/memories`, headers: { cookie: `${SESSION_COOKIE}=${TOKEN}` } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ code: "internal", message: "服务器内部错误" });
    expect(response.body).not.toContain("SQLITE_ERROR");
  });

  it("clamps a silly search limit instead of failing", async () => {
    const db = freshDb();
    const index = new core.SearchIndex(db);
    for (let i = 0; i < 60; i += 1) {
      index.upsert({ botId: "main", messageId: `m${String(i)}`, role: "user", text: `第 ${String(i)} 条 开会`, createdAt: i });
    }
    const app = start(makeDeps(makeStore(db, { search: index })));
    await app.ready();
    const cookie = { cookie: `${SESSION_COOKIE}=${TOKEN}` };

    const big = await app.inject({ method: "GET", url: `${API_BASE}/search?q=${encodeURIComponent("开会")}&limit=100000`, headers: cookie });
    expect(big.statusCode).toBe(200);
    expect((big.json() as { hits: unknown[] }).hits.length).toBeLessThanOrEqual(50);

    const negative = await app.inject({ method: "GET", url: `${API_BASE}/search?q=${encodeURIComponent("开会")}&limit=-5`, headers: cookie });
    expect(negative.statusCode).toBe(200);
    expect((negative.json() as { hits: unknown[] }).hits.length).toBe(1);

    const junk = await app.inject({ method: "GET", url: `${API_BASE}/search?q=${encodeURIComponent("开会")}&limit=abc`, headers: cookie });
    expect(junk.statusCode).toBe(200);

    const nasty = await app.inject({
      method: "GET",
      url: `${API_BASE}/search?q=${encodeURIComponent('" % _ \\ *(')}`,
      headers: cookie,
    });
    expect(nasty.statusCode).toBe(200);
    expect(nasty.json()).toMatchObject({ query: '" % _ \\ *(' });
  });
});

describe("HTTP skills: 错误返回是中文", () => {
  it("answers 404 in Chinese for an unknown skill and lists workspace skills", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-qa-skills-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    core.listSkills(dir); // workspace dir exists, no skills yet
    const skills = {
      list: () => core.listSkills(dir),
      remove: (name: string) => core.deleteSkill(dir, name),
    };
    const db = freshDb();
    const app = start(makeDeps(makeStore(db), skills));
    await app.ready();

    const listed = await app.inject({ method: "GET", url: `${API_BASE}/skills`, headers: { cookie: `${SESSION_COOKIE}=${TOKEN}` } });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ skills: [] });

    const missing = await app.inject({ method: "DELETE", url: `${API_BASE}/skills/ghost`, headers: headers() });
    expect(missing.statusCode).toBe(404);
    expect(expectChineseError(missing.json())).toContain("未找到技能");
  });
});

describe("HTTP MCP: 错误返回是中文", () => {
  function fakeMcp(overrides: Partial<Record<"create" | "update" | "delete" | "restart" | "list", () => unknown>>) {
    return {
      list: () => [] as McpServerView[],
      create: async (): Promise<McpServerView> => {
        throw new HttpError(400, "validation", "占位");
      },
      update: async (): Promise<McpServerView> => {
        throw new HttpError(400, "validation", "占位");
      },
      delete: async (): Promise<void> => undefined,
      restart: async (): Promise<McpServerView> => {
        throw new HttpError(400, "validation", "占位");
      },
      ...overrides,
    };
  }

  it("maps a validation error from the MCP manager to a 400 with its Chinese message", async () => {
    const db = freshDb();
    const mcp = fakeMcp({
      create: () => {
        throw new core.McpConfigError("validation", "请填写命令或 URL", { command: "请填写命令或 URL" });
      },
    });
    const app = start(makeDeps(makeStore(db), undefined, mcp));
    await app.ready();
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/mcp/servers`,
      headers: headers(),
      payload: { name: "x", enabled: true },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "validation", fields: { command: "请填写命令或 URL" } });
    expect(expectChineseError(response.json())).toBe("请填写命令或 URL");
  });

  it("maps not_found and conflict to 404/409", async () => {
    const db = freshDb();
    const notFound = fakeMcp({
      restart: () => {
        throw new core.McpConfigError("not_found", "未找到 MCP 服务器：ghost");
      },
    });
    const app = start(makeDeps(makeStore(db), undefined, notFound));
    await app.ready();
    const restart = await app.inject({ method: "POST", url: `${API_BASE}/mcp/servers/ghost/restart`, headers: headers() });
    expect(restart.statusCode).toBe(404);
    expect(expectChineseError(restart.json())).toContain("未找到 MCP 服务器");

    const conflict = fakeMcp({
      create: () => {
        throw new core.McpConfigError("conflict", "MCP 服务器 qa 已存在");
      },
    });
    const app2 = start(makeDeps(makeStore(db), undefined, conflict));
    await app2.ready();
    const duplicate = await app2.inject({
      method: "POST",
      url: `${API_BASE}/mcp/servers`,
      headers: headers(),
      payload: { name: "qa", command: "node", enabled: true },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(expectChineseError(duplicate.json())).toContain("已存在");
  });

  it("swallows an unexpected English error behind the generic Chinese 500", async () => {
    const db = freshDb();
    const mcp = fakeMcp({
      create: () => {
        throw new Error("spawn /usr/bin/node ENOENT");
      },
    });
    const app = start(makeDeps(makeStore(db), undefined, mcp));
    await app.ready();
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/mcp/servers`,
      headers: headers(),
      payload: { name: "qa", command: "node", enabled: true },
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ code: "internal", message: "服务器内部错误" });
    expect(response.body).not.toContain("ENOENT");
  });

  it("validates the request body in Chinese before reaching the manager", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db), undefined, fakeMcp({})));
    await app.ready();
    const badName = await app.inject({
      method: "POST",
      url: `${API_BASE}/mcp/servers`,
      headers: headers(),
      payload: { name: "Bad Name", command: "node", enabled: true },
    });
    expect(badName.statusCode).toBe(400);
    expect(expectChineseError(badName.json())).toContain("名称需为");

    const noEnabled = await app.inject({
      method: "POST",
      url: `${API_BASE}/mcp/servers`,
      headers: headers(),
      payload: { name: "qa", command: "node" },
    });
    expect(noEnabled.statusCode).toBe(400);
    expect(expectChineseError(noEnabled.json())).toContain("请设置是否启用");

    const badArgs = await app.inject({
      method: "POST",
      url: `${API_BASE}/mcp/servers`,
      headers: headers(),
      payload: { name: "qa", command: "node", enabled: true, args: [1, 2] },
    });
    expect(badArgs.statusCode).toBe(400);
    expect(expectChineseError(badArgs.json())).toContain("参数列表无效");
  });

  it("passes the removed env keys through, and leaves out a whitelist the request did not send", async () => {
    const db = freshDb();
    const seen: unknown[] = [];
    const mcp = fakeMcp({
      update: (...args: unknown[]) => {
        seen.push(args[1]);
        return { name: "qa" };
      },
    });
    const app = start(makeDeps(makeStore(db), undefined, mcp));
    await app.ready();
    const response = await app.inject({
      method: "PUT",
      url: `${API_BASE}/mcp/servers/qa`,
      headers: headers(),
      payload: { name: "qa", command: "node", enabled: true, env: { NEW: "v" }, removeEnv: ["OLD"] },
    });
    expect(response.statusCode).toBe(200);
    expect(seen).toEqual([{ name: "qa", command: "node", enabled: true, env: { NEW: "v" }, removeEnv: ["OLD"] }]);

    const bad = await app.inject({
      method: "PUT",
      url: `${API_BASE}/mcp/servers/qa`,
      headers: headers(),
      payload: { name: "qa", command: "node", enabled: true, removeEnv: "OLD" },
    });
    expect(bad.statusCode).toBe(400);
  });

  // qf-server-auth: an unwired optional dependency is a 503 "unavailable", not a 500.
  it("answers 503 in Chinese when MCP is not configured at all", async () => {
    const db = freshDb();
    const app = start(makeDeps(makeStore(db)));
    await app.ready();
    const response = await app.inject({ method: "GET", url: `${API_BASE}/mcp/servers`, headers: headers() });
    expect(response.statusCode).toBe(503);
    expect(expectChineseError(response.json())).toBe("MCP 未配置");
    expect(response.json()).toMatchObject({ code: "unavailable" });
  });
});
