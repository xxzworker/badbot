import Fastify, { type FastifyInstance } from "fastify";
import { WebSocket, type RawData } from "ws";
import {
  API_BASE,
  CSRF_HEADER,
  SESSION_COOKIE,
  WS_PATH,
  type BotConfigView,
  type CreateRoomRequest,
  type RoomConfigView,
  type RoomView,
  type ServerFrame,
  type UpdateRoomRequest,
} from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { csrfTokenFromSession, sha256Hex } from "./auth.js";
import type {
  AppStoreLike,
  AuthSessionRecord,
  AuthSessionsRepoLike,
  BotRuntimeLike,
  RoomHostLike,
  SessionPoolLike,
} from "./contracts.js";
import { HttpError } from "./errors.js";
import { requirePrincipal, type HttpDeps } from "./routes.js";
import { registerRoomRoutes } from "./routes-rooms.js";
import { createPibotServer, type PibotServer } from "./server.js";

const TOKEN = "room-session-token";
const NOW = 1_700_000_000_000;

class RoomCodedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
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

class FakeRooms implements RoomHostLike {
  configs: RoomConfigView[] = [];
  sends: Array<{ roomId: string; text: string }> = [];
  followUps: Array<{ roomId: string; botId: string; text: string }> = [];
  aborted: string[] = [];
  resetIds: string[] = [];
  removed: string[] = [];
  adminBots = new Set<string>();

  listConfigs(): RoomConfigView[] {
    return this.configs;
  }
  replyTarget(): string | undefined {
    return undefined;
  }
  listViews(): RoomView[] {
    return this.configs.map((room) => ({
      id: room.id,
      name: room.name,
      avatar: room.avatar,
      memberIds: room.memberIds,
      adminId: room.adminId,
      speakingBotIds: [],
      queue: [],
      paused: false,
    }));
  }
  view(roomId: string): RoomView | undefined {
    return this.listViews().find((room) => room.id === roomId);
  }
  history(): { messages: never[]; tools: never[]; hasMore: boolean } {
    return { messages: [], tools: [], hasMore: false };
  }
  async post(input: { roomId: string; text: string }): Promise<void> {
    if (this.configs.every((room) => room.id !== input.roomId)) {
      throw new RoomCodedError("not_found", `未找到群聊：${input.roomId}`);
    }
    this.sends.push({ roomId: input.roomId, text: input.text });
  }
  async followUp(roomId: string, botId: string, text: string): Promise<void> {
    if (this.configs.every((room) => room.id !== roomId)) {
      throw new RoomCodedError("not_found", `未找到群聊：${roomId}`);
    }
    this.followUps.push({ roomId, botId, text });
  }
  postFromBot(_roomId: string, _botId: string, _text: string): void {
    // HTTP routes do not call this; the bot tool does.
  }
  async abort(roomId: string): Promise<void> {
    this.aborted.push(roomId);
  }
  create(input: CreateRoomRequest): RoomConfigView {
    if (input.memberIds.length < 2) {
      throw new RoomCodedError("validation", "群聊成员需为 2 到 8 个");
    }
    const room: RoomConfigView = {
      id: input.id,
      name: input.name,
      avatar: input.avatar === undefined ? null : input.avatar,
      memberIds: input.memberIds,
      adminId: input.adminId,
      topic: input.topic ?? "",
      createdAt: 1,
      updatedAt: 1,
    };
    this.configs.push(room);
    this.adminBots.add(input.adminId);
    return room;
  }
  update(id: string, patch: UpdateRoomRequest): RoomConfigView {
    const current = this.configs.find((room) => room.id === id);
    if (current === undefined) throw new RoomCodedError("not_found", `未找到群聊：${id}`);
    if (patch.name !== undefined) current.name = patch.name;
    if (patch.topic !== undefined) current.topic = patch.topic;
    return current;
  }
  async delete(id: string): Promise<void> {
    const index = this.configs.findIndex((room) => room.id === id);
    if (index < 0) throw new RoomCodedError("not_found", `未找到群聊：${id}`);
    this.configs.splice(index, 1);
    this.removed.push(id);
  }
  async reset(id: string): Promise<void> {
    if (this.configs.every((room) => room.id !== id)) {
      throw new RoomCodedError("not_found", `未找到群聊：${id}`);
    }
    this.resetIds.push(id);
  }
  assertBotDeletable(botId: string): void {
    if (this.adminBots.has(botId)) {
      throw new RoomCodedError("conflict", "该机器人是群聊「协作」的管理员，无法删除");
    }
  }
  async removeBot(): Promise<void> {}
  async restore(): Promise<void> {}
  stop(): void {}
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

function makeStore(sessions: FakeSessions): AppStoreLike {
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
  };
}

function makeDeps(store: AppStoreLike, rooms: RoomHostLike): HttpDeps {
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
    rooms,
  };
}

const apps: FastifyInstance[] = [];
const servers: PibotServer[] = [];

async function start(rooms: FakeRooms, sessions: FakeSessions): Promise<FastifyInstance> {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send(error.toBody());
    }
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  const deps = makeDeps(makeStore(sessions), rooms);
  await app.register(
    async (api) => {
      registerRoomRoutes(api, deps, requirePrincipal);
    },
    { prefix: API_BASE },
  );
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const server of servers.splice(0)) await server.close();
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
  return { cookie: `${SESSION_COOKIE}=${TOKEN}`, csrf: csrfTokenFromSession(TOKEN), sessions };
}

describe("rooms HTTP", () => {
  it("returns 401 without a session", async () => {
    const app = await start(new FakeRooms(), new FakeSessions());
    const response = await app.inject({ method: "GET", url: `${API_BASE}/rooms` });
    expect(response.statusCode).toBe(401);
  });

  it("creates, lists, patches, resets and deletes a room", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const rooms = new FakeRooms();
    const app = await start(rooms, sessions);
    const headers = { cookie, [CSRF_HEADER]: csrf };

    const created = await app.inject({
      method: "POST",
      url: `${API_BASE}/rooms`,
      headers,
      payload: { id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice", topic: "修 bug" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: "team", name: "协作", adminId: "alice", memberIds: ["alice", "bob"] });

    const listed = await app.inject({ method: "GET", url: `${API_BASE}/rooms`, headers: { cookie } });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { rooms: RoomConfigView[] }).rooms).toHaveLength(1);

    const patched = await app.inject({
      method: "PATCH",
      url: `${API_BASE}/rooms/team`,
      headers,
      payload: { name: "值班" },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as RoomConfigView).name).toBe("值班");

    const reset = await app.inject({ method: "POST", url: `${API_BASE}/rooms/team/reset`, headers });
    expect(reset.statusCode).toBe(204);
    expect(rooms.resetIds).toEqual(["team"]);

    const deleted = await app.inject({ method: "DELETE", url: `${API_BASE}/rooms/team`, headers });
    expect(deleted.statusCode).toBe(204);
    expect(rooms.removed).toEqual(["team"]);
  });

  it("rejects a room with too few members", async () => {
    const { cookie, csrf, sessions } = signedCookie();
    const app = await start(new FakeRooms(), sessions);
    const response = await app.inject({
      method: "POST",
      url: `${API_BASE}/rooms`,
      headers: { cookie, [CSRF_HEADER]: csrf },
      payload: { id: "tiny", name: "太小", memberIds: ["alice"], adminId: "alice" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "validation" });
  });

  it("maps admin-bot conflict to 409", async () => {
    const rooms = new FakeRooms();
    rooms.adminBots.add("alice");
    try {
      rooms.assertBotDeletable("alice");
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toMatchObject({ code: "conflict" });
    }
  });
});

class EmptyPool implements SessionPoolLike {
  get(): BotRuntimeLike | undefined {
    return undefined;
  }
  async getOrCreate(): Promise<BotRuntimeLike> {
    throw new Error("no bots");
  }
  subscribe(): () => void {
    return () => undefined;
  }
  async dispose(): Promise<void> {}
  async disposeAll(): Promise<void> {}
}

describe("rooms websocket", () => {
  it("lists, sends and aborts through WS", async () => {
    const rooms = new FakeRooms();
    rooms.create({ id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice" });
    const server = await createPibotServer({
      pool: new EmptyPool(),
      bots: [{ id: "main", name: "管家" }],
      dataDir: "/tmp/pibot-rooms-ws",
      decideInbound: () => ({ action: "prompt", reason: "idle" }),
      readHistory: () => ({ messages: [], tools: [], hasMore: false }),
      rooms,
    });
    servers.push(server);
    const url = `${await server.listen()}${WS_PATH}`;
    const frames: ServerFrame[] = [];
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => reject(new Error("rooms ws timed out")), 3_000);
      socket.on("open", () => {
        socket.send(JSON.stringify({ id: "1", req: { type: "rooms.list" } }));
      });
      socket.on("message", (data: RawData) => {
        const frame = JSON.parse(data.toString()) as ServerFrame;
        frames.push(frame);
        if (frame.kind === "res" && frame.id === "1") {
          socket.send(JSON.stringify({ id: "2", req: { type: "room.send", roomId: "team", text: "hello" } }));
        } else if (frame.kind === "res" && frame.id === "2") {
          socket.send(JSON.stringify({ id: "3", req: { type: "room.abort", roomId: "team" } }));
        } else if (frame.kind === "res" && frame.id === "3") {
          clearTimeout(timer);
          socket.close();
          resolve();
        }
      });
      socket.on("error", reject);
    });
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "res",
          id: "1",
          ok: true,
          result: expect.objectContaining({ type: "rooms.list" }),
        }),
        expect.objectContaining({ kind: "res", id: "2", ok: true, result: { type: "ack" } }),
        expect.objectContaining({ kind: "res", id: "3", ok: true, result: { type: "ack" } }),
      ]),
    );
    expect(rooms.sends).toEqual([{ roomId: "team", text: "hello" }]);
    expect(rooms.aborted).toEqual(["team"]);
  });
});
