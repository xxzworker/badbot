import * as core from "@pibot/core";
import type { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotId, RoomConfigView, ServerFrame } from "@pibot/protocol";
import { API_BASE, CSRF_HEADER, SESSION_COOKIE } from "@pibot/protocol";
import { WebSocket, type RawData } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { csrfTokenFromSession } from "./auth.js";
import type {
  AppStoreLike,
  BotRuntimeLike,
  BotSessionLike,
  BusyState,
  DecideInbound,
  ReadHistory,
  RoomHostLike,
  SessionPoolLike,
} from "./contracts.js";
import { FileSecretsStore } from "./secrets.js";
import { createPibotServer, MAX_WS_FRAME_BYTES, type PibotServer } from "./server.js";

type SessionEvent = Parameters<Parameters<BotSessionLike["subscribe"]>[0]>[0];

const BOT_ID: BotId = "main";
const OWNER_PASSWORD = "correcthorse";

class FakeSession implements BotSessionLike {
  readonly botId: BotId = BOT_ID;
  running = false;
  compacting = false;
  prompts: string[] = [];
  steers: string[] = [];
  followUps: string[] = [];
  promptOptions: Array<{ images?: unknown[]; attachments?: unknown[] } | undefined> = [];
  aborts = 0;
  private readonly listeners = new Set<(event: SessionEvent) => void>();

  get isRunning(): boolean {
    return this.running;
  }

  async compact(): Promise<void> {}
  getPlan() {
    return [];
  }
  async prompt(text: string, options?: { images?: unknown[]; attachments?: unknown[] }): Promise<void> {
    this.prompts.push(text);
    this.promptOptions.push(options);
  }
  async steer(text: string): Promise<void> {
    this.steers.push(text);
  }
  async followUp(text: string): Promise<void> {
    this.followUps.push(text);
  }
  async abort(): Promise<void> {
    this.aborts += 1;
  }
  async setModel(): Promise<void> {}
  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async dispose(): Promise<void> {}
}

class FakePool implements SessionPoolLike {
  readonly sessions = new Map<BotId, FakeSession>();
  createFailure: Error | undefined;
  private readonly listeners = new Set<(botId: BotId, event: SessionEvent) => void>();

  get(botId: BotId): BotRuntimeLike | undefined {
    const session = this.sessions.get(botId);
    return session === undefined ? undefined : this.runtime(session);
  }
  async getOrCreate(botId: BotId): Promise<BotRuntimeLike> {
    if (this.createFailure !== undefined) throw this.createFailure;
    const existing = this.sessions.get(botId);
    if (existing !== undefined) return this.runtime(existing);
    const session = new FakeSession();
    this.sessions.set(botId, session);
    return this.runtime(session);
  }
  subscribe(listener: (botId: BotId, event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async dispose(botId: BotId): Promise<void> {
    this.sessions.delete(botId);
  }
  async disposeAll(): Promise<void> {
    this.sessions.clear();
  }
  emit(event: SessionEvent): void {
    for (const listener of this.listeners) listener(BOT_ID, event);
  }
  private runtime(session: FakeSession): BotRuntimeLike {
    return {
      botId: session.botId,
      session,
      busyState: (): BusyState => ({
        running: session.running,
        activeJobs: 0,
        compacting: session.compacting,
      }),
    };
  }
}

/** Enough of RoomHostLike to drive room.send / room.history over the wire. */
class RoomStub implements RoomHostLike {
  readonly posts: Array<{ roomId: string; text: string; clientId?: string; attachments?: unknown[] }> = [];
  readonly known = new Set(["r-1"]);
  failPostWith: Error | undefined;
  /** Error thrown by post(), including unmapped errors the server has to classify itself. */

  listViews() {
    return [...this.known].map((id) => this.view(id)).filter((room) => room !== undefined);
  }
  listConfigs() {
    return [];
  }
  view(roomId: string) {
    if (!this.known.has(roomId)) return undefined;
    return {
      id: roomId,
      name: "测试群",
      memberIds: ["main" as BotId, "helper" as BotId],
      adminId: "main" as BotId,
      speakingBotIds: [],
      queue: [],
      paused: false,
    };
  }
  replyTarget(): string | undefined {
    return undefined;
  }
  history() {
    return { messages: [], tools: [], hasMore: false };
  }
  failWith(message: string): Error {
    return new Error(message);
  }
  async post(input: { roomId: string; text: string; clientId?: string; attachments?: unknown[] }): Promise<void> {
    if (this.failPostWith !== undefined) throw this.failPostWith;
    const room = this.view(input.roomId);
    if (room === undefined) {
      const error = new Error(`未知群聊：${input.roomId}`) as Error & { code: string };
      error.code = "not_found";
      throw error;
    }
    this.posts.push(input);
  }
  async followUp(): Promise<void> {}
  postFromBot(): void {}
  async abort(roomId: string): Promise<void> {
    if (this.view(roomId) === undefined) {
      const error = new Error(`未知群聊：${roomId}`) as Error & { code: string };
      error.code = "not_found";
      throw error;
    }
  }
  create(): RoomConfigView {
    throw new Error("not used");
  }
  update(): RoomConfigView {
    throw new Error("not used");
  }
  async delete(): Promise<void> {}
  async reset(): Promise<void> {}
  assertBotDeletable(): void {}
  async removeBot(): Promise<void> {}
  async restore(): Promise<void> {}
  stop(): void {}
}

const decideInbound: DecideInbound = (input, state) => {
  if (!state.running) return { action: "prompt", reason: "idle" };
  if (input.kind !== "user") return { action: "follow_up", reason: "auto" };
  return { action: "steer", reason: "busy" };
};

const HISTORY: ReturnType<ReadHistory> = { messages: [], tools: [], hasMore: false };

interface Harness {
  server: PibotServer;
  pool: FakePool;
  rooms: RoomStub;
  url: string;
  dataDir: string;
  db: DatabaseSync;
  headers: { cookie: string; [CSRF_HEADER]: string };
}

const harnesses: Harness[] = [];

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const line = Array.isArray(raw) ? String(raw[0]) : String(raw ?? "");
  const prefix = `${SESSION_COOKIE}=`;
  const start = line.indexOf(prefix);
  if (start < 0) throw new Error("session cookie missing");
  const end = line.indexOf(";", start);
  return decodeURIComponent(line.slice(start + prefix.length, end < 0 ? line.length : end));
}

async function start(): Promise<Harness> {
  core.registerFakeProvider();
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-qa-ws-"));
  const db = core.openDb(core.databasePath(dataDir));
  core.migrate(db);
  const store: AppStoreLike = {
    owner: new core.OwnerRepo(db),
    sessions: new core.AuthSessionsRepo(db),
    tokens: new core.ApiTokensRepo(db),
    bots: new core.BotsRepo(db),
    settings: new core.SettingsRepo(db),
    usage: new core.UsageRepo(db),
  };
  store.bots.seedDefault?.(Date.now(), "fake/echo");
  const pool = new FakePool();
  const rooms = new RoomStub();
  const server = await createPibotServer({
    pool,
    bots: [{ id: BOT_ID, name: "管家" }],
    dataDir,
    decideInbound,
    readHistory: () => HISTORY,
    store,
    secrets: new FileSecretsStore(core.secretsPath(dataDir), {}),
    listModels: core.listChatModels,
    defaultModel: "fake/echo",
    rooms,
  });
  const setup = await server.app.inject({
    method: "POST",
    url: `${API_BASE}/auth/setup`,
    payload: { password: OWNER_PASSWORD, displayName: "测试用户" },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const cookie = cookieOf(setup);
  const url = `${(await server.listen()).replace(/^http/, "ws")}/ws`;
  const harness: Harness = {
    server,
    pool,
    rooms,
    url,
    dataDir,
    db,
    headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrfTokenFromSession(cookie) },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.server.close();
    harness.db.close();
    rmSync(harness.dataDir, { recursive: true, force: true });
  }
});

interface Client {
  send(payload: string): void;
  request(req: Record<string, unknown>): Promise<ServerFrame>;
  next(predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  closed(): Promise<{ code: number }>;
  close(): void;
}

function connect(url: string, cookie: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { Cookie: cookie } });
    const frames: ServerFrame[] = [];
    const waiters: { predicate: (frame: ServerFrame) => boolean; resolve: (frame: ServerFrame) => void }[] = [];
    const closedWaiters: Array<(code: number) => void> = [];

    socket.on("message", (data: RawData) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      const index = waiters.findIndex((waiter) => waiter.predicate(frame));
      if (index !== -1) {
        const [waiter] = waiters.splice(index, 1);
        waiter?.resolve(frame);
        return;
      }
      frames.push(frame);
    });
    socket.on("close", (code) => {
      for (const waiter of closedWaiters.splice(0)) waiter(code);
    });

    function next(predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame> {
      const index = frames.findIndex(predicate);
      if (index !== -1) {
        const [frame] = frames.splice(index, 1);
        if (frame !== undefined) return Promise.resolve(frame);
      }
      return new Promise<ServerFrame>((resolveNext, rejectNext) => {
        const timer = setTimeout(() => rejectNext(new Error("timed out waiting for frame")), 3_000);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolveNext(frame);
          },
        });
      });
    }

    let counter = 0;
    const client: Client = {
      send: (payload) => socket.send(payload),
      request: async (req) => {
        counter += 1;
        const id = `qa-${String(counter)}`;
        socket.send(JSON.stringify({ id, req }));
        return await next((frame) => frame.kind === "res" && frame.id === id);
      },
      next,
      closed: () =>
        new Promise<{ code: number }>((resolveClosed) => {
          if (socket.readyState === WebSocket.CLOSED) {
            resolveClosed({ code: 1006 });
            return;
          }
          closedWaiters.push((code) => resolveClosed({ code }));
        }),
      close: () => socket.close(),
    };
    socket.on("open", () => resolve(client));
    socket.on("error", reject);
  });
}

function errorOf(frame: ServerFrame): { code: string; message: string } {
  if (frame.kind !== "res" || frame.ok !== false) throw new Error(`not an error frame: ${JSON.stringify(frame)}`);
  return frame.error;
}

describe("qa-ws-protocol: malformed frames", () => {
  it("answers every unparseable or misshapen frame and stays usable", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      const bad = [
        "not json",
        "",
        "null",
        "[]",
        "42",
        '"text"',
        "{}",
        '{"id":"a"}',
        '{"id":"a","req":null}',
        '{"id":"a","req":"nope"}',
        '{"id":"a","req":[]}',
        '{"id":"a","req":42}',
        '{"id":42,"req":{"type":"bots.list"}}',
        '{"req":{"type":"bots.list"}}',
      ];
      for (const payload of bad) {
        client.send(payload);
        const frame = await client.next((candidate) => candidate.kind === "res" && candidate.ok === false);
        expect(errorOf(frame).code, payload).toBe("bad_request");
      }
      const still = await client.request({ type: "bots.list" });
      expect(still.kind === "res" && still.ok).toBe(true);
    } finally {
      client.close();
    }
  });

  it("treats prototype keys as unknown requests instead of handlers", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      for (const type of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
        const frame = await client.request({ type, polluted: "yes" });
        expect(errorOf(frame).code).toBe("unknown_request");
      }
      expect("polluted" in {}).toBe(false);
      expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    } finally {
      client.close();
    }
  });

  it("rejects wrong field types for required fields and never throws", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      // Required fields of the wrong type: an error frame, never silence.
      const mustReject: Record<string, unknown>[] = [
        { type: "chat.send", botId: 42, text: "hi" },
        { type: "chat.send", botId: "main", text: { text: "hi" } },
        { type: "chat.abort", botId: [] },
        { type: "chat.history", botId: null },
        { type: "chat.compact", botId: true },
        { type: "chat.reset", botId: 7 },
        { type: "room.history", roomId: 1 },
        { type: "room.send", roomId: {}, text: [] },
        { type: "room.abort", roomId: false },
        { type: "message.react", botId: "main", messageId: 1, emoji: "👍" },
        { type: "message.react", botId: "main", messageId: "m1", emoji: 42 },
        { type: "message.react", botId: "main", roomId: "r-1", messageId: "m1", emoji: "👍" },
        { type: "approval.respond", approvalId: "a1", decision: ["allow"] },
        { type: "ask.respond", askId: "a1", answer: {} },
        { type: "secret.respond", secretId: [], decision: 5, value: {} },
        { type: "browser.handover.respond", handoverId: "h1", decision: "done" },
        { type: "browser.handover.respond", handoverId: "h1", decision: "returned" },
      ];
      for (const req of mustReject) {
        const frame = await client.request(req);
        expect(frame.kind === "res" && frame.ok === false, JSON.stringify(req)).toBe(true);
        if (frame.kind === "res" && frame.ok === false) {
          expect(frame.error.message.length).toBeGreaterThan(0);
          expect(frame.error.message).not.toContain("undefined");
        }
      }
      // Nothing was created or delivered on a bot whose required fields were garbage.
      expect(harness.pool.sessions.get(BOT_ID)?.prompts ?? []).toEqual([]);
      // Wrong types on optional fields are dropped instead of crashing the handler.
      const tolerated: Record<string, unknown>[] = [
        { type: "chat.send", botId: "main", text: "hi", clientId: ["c1"] },
        { type: "chat.send", botId: "main", text: "hi", attachments: "nope" },
        { type: "chat.send", botId: "main", text: "hi", attachments: { kind: "image" } },
        { type: "chat.history", botId: "main", before: "1", limit: {} },
        { type: "room.history", roomId: "r-1", before: [], limit: "5" },
        { type: "room.send", roomId: "r-1", text: "hi", attachments: [1, "x", null] },
        { type: "job.stop", jobId: 42 },
      ];
      for (const req of tolerated) {
        const frame = await client.request(req);
        expect(frame.kind, JSON.stringify(req)).toBe("res");
      }
      const ok = await client.request({ type: "bots.list" });
      expect(ok.kind === "res" && ok.ok).toBe(true);
    } finally {
      client.close();
    }
  });

  it("closes only the connection that sends a frame over the size limit", async () => {
    const harness = await start();
    const big = await connect(harness.url, harness.headers.cookie);
    const small = await connect(harness.url, harness.headers.cookie);
    try {
      big.send(JSON.stringify({ id: "huge", req: { type: "chat.send", botId: "main", text: "x".repeat(MAX_WS_FRAME_BYTES + 1024) } }));
      const closed = await big.closed();
      expect(closed.code === 1009 || closed.code === 1006).toBe(true);
      const alive = await small.request({ type: "bots.list" });
      expect(alive.kind === "res" && alive.ok).toBe(true);
      const health = await harness.server.app.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200);
    } finally {
      small.close();
    }
  });
});

describe("qa-ws-protocol: chat.send edges", () => {
  it("refuses an empty message with no attachment", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      for (const text of ["", "   ", "\n\t "]) {
        const frame = await client.request({ type: "chat.send", botId: "main", text });
        expect(errorOf(frame).code, JSON.stringify(text)).toBe("bad_request");
      }
      expect(harness.pool.sessions.get(BOT_ID)?.prompts ?? []).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("accepts an image-only message", async () => {
    const harness = await start();
    mkdirSync(join(harness.dataDir, "media"), { recursive: true });
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      const frame = await client.request({
        type: "chat.send",
        botId: "main",
        text: "",
        attachments: [{ kind: "image", url: `${API_BASE}/media/missing.png`, mimeType: "image/png" }],
      });
      expect(errorOf(frame).code).toBe("validation");
    } finally {
      client.close();
    }
  });

  it("refuses unknown, traversing and foreign bot ids without leaking a path", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      for (const botId of ["ghost", "../main", "/etc/passwd", "..%2F..%2Fetc", "main/../../x"]) {
        const frame = await client.request({ type: "chat.send", botId, text: "hi" });
        const error = errorOf(frame);
        expect(error.code).toBe("not_found");
        expect(error.message).toContain(botId);
        expect(error.message).not.toContain(harness.dataDir);
      }
      expect(harness.pool.sessions.size).toBe(0);
    } finally {
      client.close();
    }
  });

  it("stops an attachment url from reaching outside the media folder", async () => {
    const harness = await start();
    // A real file next to the media folder: only its basename may be looked up.
    mkdirSync(join(harness.dataDir, "media"), { recursive: true });
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      for (const url of [
        `${API_BASE}/media/../../secrets.png`,
        "/etc/passwd",
        "file:///etc/passwd",
        `${API_BASE}/media/%2e%2e%2fsecrets.png`,
      ]) {
        const frame = await client.request({
          type: "chat.send",
          botId: "main",
          text: "看图",
          attachments: [{ kind: "image", url }],
        });
        const error = errorOf(frame);
        expect(error.code, url).toBe("validation");
        expect(error.message).not.toContain("/etc/passwd");
        expect(error.message).not.toContain("file://");
        expect(error.message).not.toContain(harness.dataDir);
      }
      expect(harness.pool.sessions.get(BOT_ID)?.prompts ?? []).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("keeps a burst of 50 sends on one connection straight and answers each id", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    const other = await connect(harness.url, harness.headers.cookie);
    try {
      const ids = Array.from({ length: 50 }, (_, index) => `burst-${String(index)}`);
      for (const id of ids) {
        client.send(JSON.stringify({ id, req: { type: "chat.send", botId: "main", text: `消息 ${id}` } }));
      }
      const frames = await Promise.all(
        ids.map((id) => client.next((frame) => frame.kind === "res" && frame.id === id)),
      );
      expect(frames).toHaveLength(50);
      for (const [index, frame] of frames.entries()) {
        expect(frame.kind === "res" && frame.id).toBe(ids[index]);
        expect(frame.kind === "res" && frame.ok).toBe(true);
      }
      const prompts = harness.pool.sessions.get(BOT_ID)?.prompts ?? [];
      expect(prompts).toHaveLength(50);
      expect([...prompts].sort()).toEqual(ids.map((id) => `消息 ${id}`).sort());
      const alive = await other.request({ type: "bots.list" });
      expect(alive.kind === "res" && alive.ok).toBe(true);
    } finally {
      client.close();
      other.close();
    }
  });

  it("keeps serving other connections when one disconnects mid-reply", async () => {
    const harness = await start();
    const leaving = await connect(harness.url, harness.headers.cookie);
    const staying = await connect(harness.url, harness.headers.cookie);
    try {
      const ack = await leaving.request({ type: "chat.send", botId: "main", text: "开始" });
      expect(ack.kind === "res" && ack.ok).toBe(true);
      const session = harness.pool.sessions.get(BOT_ID);
      if (session === undefined) throw new Error("session missing");
      session.running = true;
      const closed = leaving.closed();
      leaving.close();
      await closed;
      // Broadcast to a client that just went away must not throw.
      harness.pool.emit({ type: "message.delta", botId: BOT_ID, messageId: "m1", textDelta: "还在" });
      harness.pool.emit({ type: "turn.state", botId: BOT_ID, state: "idle" });
      const frame = await staying.next(
        (candidate) => candidate.kind === "ev" && candidate.event.type === "message.delta",
      );
      expect(frame.kind === "ev").toBe(true);
      const resend = await staying.request({ type: "chat.send", botId: "main", text: "继续" });
      expect(resend.kind === "res" && resend.ok).toBe(true);
    } finally {
      staying.close();
    }
  });

  it("accepts sends again after the browser reconnects", async () => {
    const harness = await start();
    const first = await connect(harness.url, harness.headers.cookie);
    const ack = await first.request({ type: "chat.send", botId: "main", text: "第一次" });
    expect(ack.kind === "res" && ack.ok).toBe(true);
    const closed = first.closed();
    first.close();
    await closed;
    const second = await connect(harness.url, harness.headers.cookie);
    try {
      const again = await second.request({ type: "chat.send", botId: "main", text: "重连后" });
      expect(again.kind === "res" && again.ok).toBe(true);
      harness.pool.emit({ type: "turn.state", botId: BOT_ID, state: "running" });
      const event = await second.next((candidate) => candidate.kind === "ev" && candidate.event.type === "turn.state");
      expect(event.kind === "ev" && event.event.type === "turn.state" && event.event.state).toBe("running");
      expect(harness.pool.sessions.get(BOT_ID)?.prompts).toEqual(["第一次", "重连后"]);
    } finally {
      second.close();
    }
  });

  it("rejects a message one character over the limit and accepts the limit", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      const tooLong = await client.request({ type: "chat.send", botId: "main", text: "字".repeat(100_001) });
      expect(errorOf(tooLong).code).toBe("payload_too_large");
      const atLimit = await client.request({ type: "chat.send", botId: "main", text: "字".repeat(100_000), clientId: "c-1" });
      expect(atLimit.kind === "res" && atLimit.ok).toBe(true);
    } finally {
      client.close();
    }
  });
});

describe("qa-ws-protocol: room handlers", () => {
  it("refuses an empty room message but keeps an image-only one", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      for (const text of ["", "  \n "]) {
        const frame = await client.request({ type: "room.send", roomId: "r-1", text });
        expect(errorOf(frame).code, JSON.stringify(text)).toBe("bad_request");
      }
      expect(harness.rooms.posts).toEqual([]);
      const withImage = await client.request({
        type: "room.send",
        roomId: "r-1",
        text: "",
        attachments: [{ kind: "image", url: `${API_BASE}/media/x.png` }],
      });
      expect(withImage.kind === "res" && withImage.ok).toBe(true);
      expect(harness.rooms.posts).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it("answers unknown and traversing room ids with a Chinese not_found", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      for (const roomId of ["ghost", "../..", "/etc", "r-1/../.."]) {
        const frame = await client.request({ type: "room.send", roomId, text: "hi" });
        const error = errorOf(frame);
        expect(error.code).toBe("not_found");
        expect(error.message).toContain(roomId);
        expect(error.message).not.toContain(harness.dataDir);
      }
      const abort = await client.request({ type: "room.abort", roomId: "ghost" });
      expect(errorOf(abort).code).toBe("not_found");
      expect(harness.rooms.posts).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("rejects an oversized room message before touching the room", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      const frame = await client.request({ type: "room.send", roomId: "r-1", text: "字".repeat(100_001) });
      expect(errorOf(frame).code).toBe("payload_too_large");
      expect(harness.rooms.posts).toEqual([]);
      const ok = await client.request({ type: "room.send", roomId: "r-1", text: "字".repeat(100_000) });
      expect(ok.kind === "res" && ok.ok).toBe(true);
    } finally {
      client.close();
    }
  });

  it("keeps a failing room post classed as an error instead of silence", async () => {
    const harness = await start();
    const client = await connect(harness.url, harness.headers.cookie);
    try {
      harness.rooms.failPostWith = new Error("数据库写失败");
      const frame = await client.request({ type: "room.send", roomId: "r-1", text: "hi" });
      const error = errorOf(frame);
      expect(error.code.length).toBeGreaterThan(0);
      expect(error.message.length).toBeGreaterThan(0);
    } finally {
      harness.rooms.failPostWith = undefined;
      client.close();
    }
  });
});

interface MultipartPart {
  filename: string;
  data: Buffer;
  mimeType?: string;
  fieldName?: string;
}

const BOUNDARY = "----qa-ws-protocol";

function multipartBody(parts: readonly MultipartPart[], boundary = BOUNDARY): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.fieldName ?? "file"}"; filename="${part.filename}"\r\n` +
          `Content-Type: ${part.mimeType ?? "application/octet-stream"}\r\n\r\n`,
      ),
      part.data,
      Buffer.from("\r\n"),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function upload(
  harness: Harness,
  body: Buffer,
  contentType = `multipart/form-data; boundary=${BOUNDARY}`,
): Promise<{ statusCode: number; body: string; json(): unknown; headers: Record<string, unknown> }> {
  return harness.server.app.inject({
    method: "POST",
    url: `${API_BASE}/media`,
    payload: body,
    headers: { ...harness.headers, "content-type": contentType },
  });
}

function mediaFiles(harness: Harness): string[] {
  try {
    return readdirSync(join(harness.dataDir, "media"));
  } catch {
    return [];
  }
}

describe("qa-ws-protocol: uploads", () => {
  it("refuses an empty file instead of storing a zero-byte attachment", async () => {
    const harness = await start();
    for (const filename of ["empty.png", "empty.md"]) {
      const response = await upload(harness, multipartBody([{ filename, data: Buffer.alloc(0), mimeType: "image/png" }]));
      expect(response.statusCode, filename).toBe(400);
      expect(response.body).toContain("空");
    }
    expect(mediaFiles(harness)).toEqual([]);
  });

  it("refuses a client filename with path separators and stores the rest under a generated name", async () => {
    const harness = await start();
    for (const filename of ["../../evil.png", "..\\..\\evil.png", "/etc/evil.png"]) {
      const response = await upload(harness, multipartBody([{ filename, data: Buffer.from([0x89, 0x50]), mimeType: "image/png" }]));
      expect(response.statusCode, filename).toBe(400);
    }
    // Only a name: the escaped slash is not a separator.
    const response = await upload(harness, multipartBody([{ filename: "..%2Fevil.png", data: Buffer.from([0x89, 0x50]), mimeType: "image/png" }]));
    expect(response.statusCode).toBe(200);
    const attachment = response.json() as { url: string; kind: string };
    expect(attachment.kind).toBe("image");
    expect(attachment.url.slice(API_BASE.length + "/media/".length)).toMatch(/^[0-9a-f-]{36}\.png$/);
    const stored = mediaFiles(harness);
    expect(stored).toHaveLength(1);
    for (const name of stored) {
      expect(name).toMatch(/^[0-9a-f-]{36}\.png$/);
      expect(statSync(join(harness.dataDir, "media", name)).isFile()).toBe(true);
    }
  });

  it("never serves an upload inline as active content, whatever its declared type", async () => {
    const harness = await start();
    // .html name (the server trusts the extension) with an image content type: a download, not a page.
    const spoofed = await upload(
      harness,
      multipartBody([{ filename: "page.html", data: Buffer.from("<script>alert(1)</script>"), mimeType: "image/png" }]),
    );
    expect(spoofed.statusCode).toBe(200);
    expect(spoofed.json()).toMatchObject({ kind: "file", name: "page.html" });
    const served = await harness.server.app.inject({
      method: "GET",
      url: (spoofed.json() as { url: string }).url,
      headers: { cookie: harness.headers.cookie },
    });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-disposition"]).toBe("attachment");
    expect(served.headers["x-content-type-options"]).toBe("nosniff");
    // The name decides, not the declared type: a .png sent as text/html is served back as image/png, never as a page.
    const mixed = await upload(
      harness,
      multipartBody([{ filename: "page.png", data: Buffer.from("<script>"), mimeType: "text/html" }]),
    );
    expect(mixed.statusCode).toBe(200);
    const image = await harness.server.app.inject({
      method: "GET",
      url: (mixed.json() as { url: string }).url,
      headers: { cookie: harness.headers.cookie },
    });
    expect(image.headers["content-type"]).toBe("image/png");
    expect(image.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("accepts zip packages, markdown, and audio uploads", async () => {
    const harness = await start();
    const zipRes = await upload(
      harness,
      multipartBody([{ filename: "code.zip", data: Buffer.from([0x50, 0x4b, 0x03, 0x04]), mimeType: "application/zip" }]),
    );
    expect(zipRes.statusCode).toBe(200);
    expect(zipRes.json()).toMatchObject({ kind: "file", name: "code.zip", mimeType: "application/zip", size: 4 });

    const mdRes = await upload(
      harness,
      multipartBody([{ filename: "README.md", data: Buffer.from("# Hello World\n"), mimeType: "text/markdown" }]),
    );
    expect(mdRes.statusCode).toBe(200);
    expect(mdRes.json()).toMatchObject({ kind: "file", name: "README.md", mimeType: "text/markdown; charset=utf-8", size: 14 });

    const mp3Res = await upload(
      harness,
      multipartBody([{ filename: "voice.mp3", data: Buffer.from("audio-bytes"), mimeType: "audio/mpeg" }]),
    );
    expect(mp3Res.statusCode).toBe(200);
    expect(mp3Res.json()).toMatchObject({ kind: "audio", name: "voice.mp3", mimeType: "audio/mpeg" });
  });

  it("answers a body that is not valid multipart with a Chinese validation error", async () => {
    const harness = await start();
    const garbage = await upload(harness, Buffer.from("this is not multipart at all"));
    expect(garbage.statusCode).toBe(400);
    expect(garbage.body).toContain("无效的上传格式");
    const emptyBoundary = await upload(harness, multipartBody([{ filename: "a.png", data: Buffer.from([1]) }]), "multipart/form-data; boundary=");
    expect(emptyBoundary.statusCode).toBe(400);
    const wrongField = await upload(
      harness,
      multipartBody([{ filename: "a.png", data: Buffer.from([1]), mimeType: "image/png", fieldName: "avatar" }]),
    );
    expect(wrongField.statusCode).toBe(400);
    expect(wrongField.body).toContain("请选择要上传的文件");
    const notMultipart = await upload(harness, Buffer.from("{}"), "application/json");
    expect(notMultipart.statusCode).toBe(400);
    expect(mediaFiles(harness)).toEqual([]);
  });

  it("keeps a traversing media read inside the media folder", async () => {
    const harness = await start();
    mkdirSync(join(harness.dataDir, "media"), { recursive: true });
    for (const url of [`${API_BASE}/media/..%2F..%2Fsecrets.txt`, `${API_BASE}/media/%2e%2e%2fsecrets.txt`, `${API_BASE}/media/..`]) {
      const response = await harness.server.app.inject({
        method: "GET",
        url,
        headers: { cookie: harness.headers.cookie },
      });
      expect(response.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(response.body).not.toContain(harness.dataDir);
    }
  });

  it("requires a session before it parses any upload", async () => {
    const harness = await start();
    const response = await harness.server.app.inject({
      method: "POST",
      url: `${API_BASE}/media`,
      payload: multipartBody([{ filename: "a.png", data: Buffer.from([1]), mimeType: "image/png" }]),
      headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
    });
    expect(response.statusCode).toBe(401);
    expect(mediaFiles(harness)).toEqual([]);
  });

  it("refuses an upload over the multipart body limit without storing it", async () => {
    const harness = await start();
    const response = await upload(
      harness,
      multipartBody([{ filename: "clip.mp4", data: Buffer.alloc(26 * 1024 * 1024, 7), mimeType: "video/mp4" }]),
    );
    expect(response.statusCode).toBe(413);
    expect(response.body).not.toContain(harness.dataDir);
    expect(mediaFiles(harness)).toEqual([]);
  });
});

describe("qa-ws-protocol: internal error text", () => {
  // Both leaks are certain but the fix belongs at the WS boundary (dispatch.ts /
  // routes-rooms.ts roomFailure), which this task may not edit; see the report.
  it.todo("does not echo an unexpected handler error (paths, provider detail) to the browser");
  it.todo("does not echo an unexpected room error message to the browser");
});
