import type { BotId, ChatMessage, PlanItem, RequestFrame, ServerFrame } from "@pibot/protocol";
import { WS_PATH } from "@pibot/protocol";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, type RawData } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrate, openDb, ReactionsRepo } from "@pibot/core";
import { DEFAULT_BOT } from "./config.js";
import type {
  BotRuntimeLike,
  BotSessionLike,
  BusyState,
  DecideInbound,
  HistoryPage,
  ReactionsRepoLike,
  ReadHistory,
  SessionPoolLike,
} from "./contracts.js";
import { createPibotServer, shouldDropSlowConsumer, SLOW_CONSUMER_BUFFER_BYTES, type PibotServer } from "./server.js";
import { MAX_CHAT_MESSAGE_CHARS } from "./chat-deliver.js";

const DATA_DIR = "/tmp/pibot-test-data";

class FakeSession implements BotSessionLike {
  readonly botId: BotId;
  running = false;
  prompts: string[] = [];
  sentClientIds: Array<{ via: string; clientId: string | undefined }> = [];
  /** attachments handed to prompt/followUp, per call */
  sentAttachments: unknown[] = [];
  rejectNextPrompt = false;
  steers: string[] = [];
  followUps: string[] = [];
  followUpImages: Array<unknown[] | undefined> = [];
  followUpAttachments: unknown[] = [];
  aborts = 0;
  disposed = false;
  private readonly listeners = new Set<(event: ServerFrameEvent) => void>();

  constructor(botId: BotId) {
    this.botId = botId;
  }

  get isRunning(): boolean {
    return this.running;
  }

  compacting = false;
  plan: PlanItem[] = [];

  compactCalls = 0;

  async compact(): Promise<void> {
    if (this.compacting) {
      const error = new Error("正在压缩上下文，请稍候") as Error & { code: string };
      error.code = "conflict";
      throw error;
    }
    this.compactCalls += 1;
  }

  getPlan() {
    return this.plan;
  }

  async prompt(text: string, options?: { attachments?: unknown[]; clientId?: string }): Promise<void> {
    this.prompts.push(text);
    this.sentClientIds.push({ via: "prompt", clientId: options?.clientId });
    this.sentAttachments.push(options?.attachments);
    if (this.rejectNextPrompt) {
      this.rejectNextPrompt = false;
      throw new Error("prompt rejected");
    }
  }

  async steer(text: string, _images?: unknown[], _attachments?: unknown[], clientId?: string): Promise<void> {
    this.steers.push(text);
    this.sentClientIds.push({ via: "steer", clientId });
  }

  async followUp(text: string, images?: unknown[], attachments?: unknown[], clientId?: string): Promise<void> {
    this.followUps.push(text);
    this.sentClientIds.push({ via: "followUp", clientId });
    this.followUpImages.push(images);
    this.followUpAttachments.push(attachments);
  }

  async abort(): Promise<void> {
    this.aborts += 1;
  }

  async setModel(_modelId: string): Promise<void> {
    // Fake sessions do not talk to pi.
  }

  subscribe(listener: (event: ServerFrameEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

type ServerFrameEvent = Parameters<Parameters<BotSessionLike["subscribe"]>[0]>[0];

class FakePool implements SessionPoolLike {
  readonly sessions = new Map<BotId, FakeSession>();
  private readonly listeners = new Set<(botId: BotId, event: ServerFrameEvent) => void>();

  get(botId: BotId): BotRuntimeLike | undefined {
    const session = this.sessions.get(botId);
    return session === undefined ? undefined : this.runtime(session);
  }

  async getOrCreate(botId: BotId): Promise<BotRuntimeLike> {
    const existing = this.sessions.get(botId);
    if (existing !== undefined) return this.runtime(existing);
    const session = new FakeSession(botId);
    this.sessions.set(botId, session);
    session.subscribe((event) => {
      for (const listener of this.listeners) listener(botId, event);
    });
    return this.runtime(session);
  }

  subscribe(listener: (botId: BotId, event: ServerFrameEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(botId: BotId): Promise<void> {
    const session = this.sessions.get(botId);
    if (session === undefined) return;
    this.sessions.delete(botId);
    await session.dispose();
  }

  async disposeAll(): Promise<void> {
    for (const session of this.sessions.values()) await session.dispose();
    this.sessions.clear();
  }

  emit(botId: BotId, event: ServerFrameEvent): void {
    for (const listener of this.listeners) listener(botId, event);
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

const decideInbound: DecideInbound = (input, state, mode) => {
  if (state.compacting) {
    if (input.kind === "wakeup") return { action: "defer", reason: "wakeup-while-compacting" };
    return { action: "follow_up", reason: "compacting" };
  }
  if (!state.running) return { action: "prompt", reason: "idle" };
  if (input.kind !== "user") return { action: "follow_up", reason: "autonomous" };
  if (mode === "queue") return { action: "follow_up", reason: "queue" };
  return { action: "steer", reason: "steer" };
};

const HISTORY: HistoryPage = {
  messages: [
    { id: "e1", botId: "main", role: "user", text: "早", createdAt: 1 },
    { id: "e2", botId: "main", role: "assistant", text: "早呀", createdAt: 2 },
  ],
  tools: [],
  hasMore: false,
};

interface TestServer {
  server: PibotServer;
  pool: FakePool;
  url: string;
  historyQueries: { botId: BotId; dataDir: string; before?: import("@pibot/protocol").HistoryBefore; limit?: number }[];
}

let running: TestServer | undefined;

async function start(
  options: {
    token?: string;
    dataDir?: string;
    imageModel?: boolean;
    reactions?: ReactionsRepoLike;
    leaveNote?: (botId: string, text: string) => Promise<void>;
    version?: string;
  } = {},
): Promise<TestServer> {
  const pool = new FakePool();
  const historyQueries: TestServer["historyQueries"] = [];
  const readHistory: ReadHistory = (query) => {
    historyQueries.push(query);
    return HISTORY;
  };
  const server = await createPibotServer({
    pool,
    bots: [DEFAULT_BOT],
    dataDir: options.dataDir ?? DATA_DIR,
    decideInbound,
    readHistory,
    ...(options.reactions !== undefined ? { reactions: options.reactions } : {}),
    ...(options.leaveNote !== undefined ? { leaveNote: options.leaveNote } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(options.imageModel === true
      ? {
          defaultModel: "deepseek/vision-test",
          listModels: () => [{ id: "deepseek/vision-test", name: "看图", provider: "deepseek" as const, providerName: "deepseek", supportsImages: true }],
        }
      : {}),
  });
  const base = await server.listen();
  const url = base.replace(/^http/, "ws") + WS_PATH;
  const testServer: TestServer = { server, pool, url, historyQueries };
  running = testServer;
  return testServer;
}

afterEach(async () => {
  if (running !== undefined) {
    await running.server.close();
    running = undefined;
  }
});

interface Client {
  socket: WebSocket;
  request(req: RequestFrame["req"]): Promise<ServerFrame>;
  next(predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  close(): void;
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const frames: ServerFrame[] = [];
    const waiters: { predicate: (frame: ServerFrame) => boolean; resolve: (frame: ServerFrame) => void }[] = [];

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
    async function request(req: RequestFrame["req"]): Promise<ServerFrame> {
      counter += 1;
      const id = `req-${counter}`;
      socket.send(JSON.stringify({ id, req } satisfies RequestFrame));
      return await next((frame) => frame.kind === "res" && frame.id === id);
    }

    socket.on("open", () => {
      resolve({
        socket,
        request,
        next,
        close: () => socket.close(),
      });
    });
    socket.on("error", reject);
  });
}

function ack(frame: ServerFrame): boolean {
  return frame.kind === "res" && frame.ok && frame.result.type === "ack";
}

describe("server: bots.list", () => {
  it("lists the default bot with its turn state", async () => {
    const { url } = await start();
    const client = await connect(url);
    const frame = await client.request({ type: "bots.list" });
    expect(frame).toEqual({
      kind: "res",
      id: "req-1",
      ok: true,
      result: {
        type: "bots.list",
        bots: [{ id: "main", name: "管家", state: "idle", activeJobs: 0 }],
      },
    });
    client.close();
  });

  it("health reports bounded operational counters", async () => {
    const { server } = await start();
    const response = await server.app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      liveSessions: 0,
      pooledBots: 0,
      wsClients: 0,
      inboxQueuedRows: 0,
      unknownJobs: 0,
      evictionsSinceBoot: 0,
      slowConsumerDrops: 0,
    });
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    // An unknown build is not reported at all, so the app never compares against a placeholder.
    expect(response.json()).not.toHaveProperty("version");
  });

  it("health reports the running build so an open tab can notice a deploy", async () => {
    const { server } = await start({ version: "a1b2c3d · 2026-11-08" });
    const response = await server.app.inject({ method: "GET", url: "/healthz" });
    expect(response.json()).toMatchObject({ ok: true, version: "a1b2c3d · 2026-11-08" });
  });

  it("drops a fake socket once its buffered amount exceeds one MiB", () => {
    const socket = { bufferedAmount: 0 };
    expect(shouldDropSlowConsumer(socket)).toBe(false);
    socket.bufferedAmount = SLOW_CONSUMER_BUFFER_BYTES + 1;
    expect(shouldDropSlowConsumer(socket)).toBe(true);
  });
});

describe("server: message.react", () => {
  it("stores a reaction, broadcasts it, and notes the bot that wrote the message", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const reactions = new ReactionsRepo(db);
    const notes: Array<{ botId: string; text: string }> = [];
    const { url } = await start({
      reactions,
      leaveNote: async (botId, text) => {
        notes.push({ botId, text });
      },
    });
    const client = await connect(url);
    try {
      const add = await client.request({ type: "message.react", botId: "main", messageId: "e2", emoji: "👍" });
      expect(ack(add)).toBe(true);
      expect(reactions.list({ botId: "main" }, ["e2"]).get("e2")).toEqual([
        { emoji: "👍", count: 1, mine: true },
      ]);
      const added = await client.next(
        (frame) => frame.kind === "ev" && frame.event.type === "message.reactions",
      );
      expect(added).toEqual({
        kind: "ev",
        event: {
          type: "message.reactions",
          botId: "main",
          messageId: "e2",
          reactions: [{ emoji: "👍", count: 1, mine: true }],
        },
      });
      await vi.waitFor(() => expect(notes).toHaveLength(1));
      expect(notes[0]?.botId).toBe("main");
      expect(notes[0]?.text).toContain("早呀");
      expect(notes[0]?.text).toContain("👍");

      const remove = await client.request({ type: "message.react", botId: "main", messageId: "e2", emoji: "👍" });
      expect(ack(remove)).toBe(true);
      expect(reactions.list({ botId: "main" }, ["e2"]).get("e2")).toBeUndefined();
      const removed = await client.next(
        (frame) => frame.kind === "ev" && frame.event.type === "message.reactions",
      );
      expect(removed.kind === "ev" && removed.event.type === "message.reactions" && removed.event.reactions).toEqual(
        [],
      );
      // Cancelling is not news: no second note.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(notes).toHaveLength(1);
    } finally {
      client.close();
      db.close();
    }
  });

  it("stores a reaction on a just-streamed message under its transcript entry id", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const reactions = new ReactionsRepo(db);
    const notes: string[] = [];
    const { url, pool } = await start({
      reactions,
      leaveNote: async (_botId, text) => {
        notes.push(text);
      },
    });
    const runtime = await pool.getOrCreate("main");
    Object.assign(runtime.session, {
      persistedMessageId: (id: string) => (id === "live-2" ? "e2" : undefined),
    });
    const client = await connect(url);
    try {
      const add = await client.request({ type: "message.react", botId: "main", messageId: "live-2", emoji: "👍" });
      expect(ack(add)).toBe(true);
      expect(reactions.list({ botId: "main" }, ["e2"]).get("e2")).toEqual([{ emoji: "👍", count: 1, mine: true }]);
      expect(reactions.list({ botId: "main" }, ["live-2"]).get("live-2")).toBeUndefined();
      const ids: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const frame = await client.next(
          (next) => next.kind === "ev" && next.event.type === "message.reactions" && !ids.includes(next.event.messageId),
        );
        if (frame.kind === "ev" && frame.event.type === "message.reactions") ids.push(frame.event.messageId);
      }
      expect(ids.sort()).toEqual(["e2", "live-2"]);
      await vi.waitFor(() => expect(notes).toHaveLength(1));
      expect(notes[0]).toContain("早呀");
    } finally {
      client.close();
      db.close();
    }
  });

  it("broadcasts but does not note a reaction on the owner's message", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const reactions = new ReactionsRepo(db);
    const notes: string[] = [];
    const { url } = await start({
      reactions,
      leaveNote: async (_botId, text) => {
        notes.push(text);
      },
    });
    const client = await connect(url);
    try {
      const add = await client.request({ type: "message.react", botId: "main", messageId: "e1", emoji: "❤️" });
      expect(ack(add)).toBe(true);
      await client.next((frame) => frame.kind === "ev" && frame.event.type === "message.reactions");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(notes).toEqual([]);
    } finally {
      client.close();
      db.close();
    }
  });

  it("rejects emoji outside the fixed set", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const { url } = await start({ reactions: new ReactionsRepo(db) });
    const client = await connect(url);
    try {
      client.socket.send(
        JSON.stringify({ id: "bad-emoji", req: { type: "message.react", botId: "main", messageId: "e2", emoji: "🍕" } }),
      );
      const frame = await client.next((next) => next.kind === "res" && next.id === "bad-emoji");
      expect(frame).toMatchObject({ kind: "res", ok: false, error: { code: "bad_request" } });
    } finally {
      client.close();
      db.close();
    }
  });
});

describe("server: chat.send", () => {
  it("rejects an oversized message before creating a session", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    const frame = await client.request({
      type: "chat.send",
      botId: "main",
      text: "x".repeat(MAX_CHAT_MESSAGE_CHARS + 1),
    });
    expect(frame).toMatchObject({ kind: "res", ok: false, error: { code: "payload_too_large" } });
    expect(pool.sessions.has("main")).toBe(false);
    client.close();
  });

  it("prompts when idle", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    const frame = await client.request({ type: "chat.send", botId: "main", text: "你好" });
    expect(ack(frame)).toBe(true);
    expect(pool.sessions.get("main")?.prompts).toEqual(["你好"]);
    expect(pool.sessions.get("main")?.steers).toEqual([]);
    client.close();
  });

  it("echoes clientId on the user ChatMessage", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    const send = await client.request({ type: "chat.send", botId: "main", text: "hi", clientId: "c1" });
    expect(ack(send)).toBe(true);
    const message = { id: "u1", botId: "main" as const, role: "user" as const, text: "hi", createdAt: 1 };
    pool.emit("main", { type: "message.start", message });
    pool.emit("main", { type: "message.end", botId: "main", messageId: "u1", message });
    const started = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "message.start",
    );
    expect(
      started.kind === "ev" && started.event.type === "message.start" && started.event.message.clientId,
    ).toBe("c1");
    client.close();
  });

  it("stamps a bot-delivered message with its origin and sender", async () => {
    const { server, pool, url } = await start();
    const client = await connect(url);
    const text = "[来自 Helper 的消息]\n在吗";
    await server.deliverBotMessage({ botId: "main", text, fromBotId: "helper" });
    expect(pool.sessions.get("main")?.followUps).toEqual([text]);

    // Idle before pi echoes the queued follow-up must not drop the metadata.
    pool.emit("main", { type: "turn.state", botId: "main", state: "idle" });
    const message = { id: "u-bot", botId: "main" as const, role: "user" as const, text, createdAt: 1 };
    pool.emit("main", { type: "message.start", message });

    const started = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "message.start",
    );
    expect(started.kind === "ev" && started.event.type === "message.start" && started.event.message.origin).toBe(
      "bot",
    );
    expect(
      started.kind === "ev" && started.event.type === "message.start" && started.event.message.fromBotId,
    ).toBe("helper");
    client.close();
  });

  it("delivers images to the target session as image content", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-deliver-"));
    try {
      mkdirSync(join(dataDir, "media"));
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      writeFileSync(join(dataDir, "media", "cat.png"), bytes);
      const { server, pool } = await start({ dataDir });
      const text = "[来自 Helper 的消息]\n看图";
      const photo = {
        kind: "image" as const,
        url: "/api/media/cat.png",
        name: "猫.png",
        mimeType: "image/png",
      };
      await server.deliverBotMessage({
        botId: "main",
        text,
        fromBotId: "helper",
        attachments: [photo],
      });
      const session = pool.sessions.get("main");
      expect(session?.followUps).toEqual([text]);
      expect(session?.followUpAttachments).toEqual([[photo]]);
      expect(session?.followUpImages[0]?.[0]).toMatchObject({ type: "image", mimeType: "image/png" });
      expect(session?.followUpImages[0]?.[0]).toMatchObject({ data: bytes.toString("base64") });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does not shift a later clientId after a rejected prompt", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    const session = await pool.getOrCreate("main");
    (session.session as FakeSession).rejectNextPrompt = true;
    expect(ack(await client.request({ type: "chat.send", botId: "main", text: "拒绝", clientId: "old" }))).toBe(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(ack(await client.request({ type: "chat.send", botId: "main", text: "后续", clientId: "new" }))).toBe(true);
    const message = { id: "u2", botId: "main" as const, role: "user" as const, text: "后续", createdAt: 2 };
    pool.emit("main", { type: "message.start", message });
    pool.emit("main", { type: "message.end", botId: "main", messageId: "u2", message });
    const started = await client.next(
      (frame) =>
        frame.kind === "ev" &&
        frame.event.type === "message.start" &&
        frame.event.message.text === "后续",
    );
    expect(started.kind === "ev" && started.event.type === "message.start"
      ? started.event.message.clientId
      : undefined).toBe("new");
    client.close();
  });

  it("steers when the bot is busy", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "第一条" });
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.running = true;
    pool.emit("main", { type: "turn.state", botId: "main", state: "running" });

    const frame = await client.request({ type: "chat.send", botId: "main", text: "插一句" });
    expect(ack(frame)).toBe(true);
    expect(session.prompts).toEqual(["第一条"]);
    expect(session.steers).toEqual(["插一句"]);
    client.close();
  });

  it("queues a follow-up when policy says queue", async () => {
    const pool = new FakePool();
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: DATA_DIR,
      decideInbound,
      readHistory: () => HISTORY,
      busyMode: "queue",
    });
    const url = (await server.listen()).replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };

    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "一" });
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.running = true;
    const frame = await client.request({ type: "chat.send", botId: "main", text: "二" });
    expect(ack(frame)).toBe(true);
    expect(session.followUps).toEqual(["二"]);
    client.close();
  });

  it("aborts then prompts when policy says interrupt", async () => {
    const pool = new FakePool();
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: DATA_DIR,
      decideInbound: () => ({ action: "abort_then_prompt", reason: "interrupt" }),
      readHistory: () => HISTORY,
    });
    const url = (await server.listen()).replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };

    const client = await connect(url);
    const frame = await client.request({ type: "chat.send", botId: "main", text: "重来" });
    expect(ack(frame)).toBe(true);
    const session = pool.sessions.get("main");
    expect(session?.aborts).toBe(1);
    expect(session?.prompts).toEqual(["重来"]);
    client.close();
  });

  it("cancels outstanding ask peers when the inbound aborts the turn", async () => {
    const pool = new FakePool();
    const aborted: string[] = [];
    const abortAsks = (botId: string): string[] => {
      aborted.push(botId);
      if (botId === "main") return ["helper"];
      if (botId === "helper") return ["other"];
      return [];
    };
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT, { id: "helper", name: "助手" }, { id: "other", name: "旁人" }],
      dataDir: DATA_DIR,
      decideInbound: () => ({ action: "abort_then_prompt", reason: "interrupt" }),
      readHistory: () => HISTORY,
      abortAsks,
    });
    const url = (await server.listen()).replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };
    await pool.getOrCreate("main");
    await pool.getOrCreate("helper");
    await pool.getOrCreate("other");
    const client = await connect(url);
    const frame = await client.request({ type: "chat.send", botId: "main", text: "打断" });
    expect(ack(frame)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(aborted).toEqual(["main", "helper"]);
    expect(pool.sessions.get("main")?.aborts).toBe(1);
    expect(pool.sessions.get("helper")?.aborts).toBe(1);
    expect(pool.sessions.get("other")?.aborts).toBe(0);
    expect(pool.sessions.get("main")?.prompts).toEqual(["打断"]);
    client.close();
  });

  it("does not cancel ask peers when the inbound is a steer", async () => {
    const pool = new FakePool();
    const aborted: string[] = [];
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT, { id: "helper", name: "助手" }],
      dataDir: DATA_DIR,
      decideInbound,
      readHistory: () => HISTORY,
      abortAsks: (botId) => {
        aborted.push(botId);
        return botId === "main" ? ["helper"] : [];
      },
    });
    const url = (await server.listen()).replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "第一条" });
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.running = true;
    const frame = await client.request({ type: "chat.send", botId: "main", text: "插一句" });
    expect(ack(frame)).toBe(true);
    expect(session.steers).toEqual(["插一句"]);
    expect(aborted).toEqual([]);
    expect(pool.sessions.get("helper")).toBeUndefined();
    client.close();
  });

  it("rejects unknown bots", async () => {
    const { url } = await start();
    const client = await connect(url);
    const frame = await client.request({ type: "chat.send", botId: "ghost", text: "hi" });
    expect(frame).toEqual({
      kind: "res",
      id: "req-1",
      ok: false,
      error: { code: "not_found", message: "未知 bot：ghost" },
    });
    client.close();
  });
});

describe("server: chat.abort", () => {
  it("aborts the running turn and acks immediately", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "开始" });
    const frame = await client.request({ type: "chat.abort", botId: "main" });
    expect(ack(frame)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pool.sessions.get("main")?.aborts).toBe(1);
    client.close();
  });

  it("acks when nothing is running", async () => {
    const { url } = await start();
    const client = await connect(url);
    const frame = await client.request({ type: "chat.abort", botId: "main" });
    expect(ack(frame)).toBe(true);
    client.close();
  });

  it("aborts direct ask peers without recursing further", async () => {
    const pool = new FakePool();
    const aborted: string[] = [];
    const abortAsks = (botId: string): string[] => {
      aborted.push(botId);
      if (botId === "main") return ["helper"];
      if (botId === "helper") return ["other"];
      return [];
    };
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT, { id: "helper", name: "助手" }, { id: "other", name: "旁人" }],
      dataDir: DATA_DIR,
      decideInbound,
      readHistory: () => HISTORY,
      abortAsks,
    });
    const base = await server.listen();
    const url = base.replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };
    await pool.getOrCreate("main");
    await pool.getOrCreate("helper");
    await pool.getOrCreate("other");
    const client = await connect(url);
    const frame = await client.request({ type: "chat.abort", botId: "main" });
    expect(ack(frame)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(aborted).toEqual(["main", "helper"]);
    expect(pool.sessions.get("main")?.aborts).toBe(1);
    expect(pool.sessions.get("helper")?.aborts).toBe(1);
    expect(pool.sessions.get("other")?.aborts).toBe(0);
    client.close();
  });
});

describe("server: chat.history", () => {
  it("forwards an entry cursor over WebSocket", async () => {
    const { url, historyQueries } = await start();
    const client = await connect(url);
    const before = { createdAt: 99, id: "entry-2" };
    const frame = await client.request({ type: "chat.history", botId: "main", before, limit: 1 });
    expect(frame.kind === "res" && frame.ok).toBe(true);
    expect(historyQueries[0]).toMatchObject({ before, limit: 1 });
    client.close();
  });

  it("returns the page from core and forwards pagination", async () => {
    const { url, historyQueries, pool } = await start();
    const client = await connect(url);
    const frame = await client.request({ type: "chat.history", botId: "main", before: 99, limit: 5 });
    expect(frame).toEqual({
      kind: "res",
      id: "req-1",
      ok: true,
      result: { type: "chat.history", messages: HISTORY.messages, tools: HISTORY.tools, hasMore: false },
    });
    expect(historyQueries).toEqual([{ botId: "main", dataDir: DATA_DIR, before: 99, limit: 5, turnLive: false }]);
    expect(pool.get("main")).toBeUndefined();
    client.close();
  });

  it("warms the session when opening the latest history page", async () => {
    const { url, pool } = await start();
    expect(pool.get("main")).toBeUndefined();
    const client = await connect(url);
    await client.request({ type: "chat.history", botId: "main" });
    await Promise.resolve();
    expect(pool.get("main")).toBeDefined();
    client.close();
  });
});

describe("server: events", () => {
  it("pushes every bot event to every connection as an ev frame", async () => {
    const { url, pool } = await start();
    const first = await connect(url);
    const second = await connect(url);

    const delta = {
      type: "message.delta" as const,
      botId: "main",
      messageId: "m1",
      textDelta: "你",
    };
    pool.emit("main", delta);

    const expected: ServerFrame = { kind: "ev", event: delta };
    expect(await first.next((frame) => frame.kind === "ev")).toEqual(expected);
    expect(await second.next((frame) => frame.kind === "ev")).toEqual(expected);
    first.close();
    second.close();
  });

  it("pushes turn.state and tool.update frames unchanged", async () => {
    const { url, pool } = await start();
    const client = await connect(url);

    const tool = {
      id: "c1",
      botId: "main",
      messageId: "m1",
      name: "bash",
      class: "activity" as const,
      summary: "bash: pnpm test",
      status: "running" as const,
      startedAt: 1,
    };
    pool.emit("main", { type: "tool.update", tool });
    pool.emit("main", { type: "turn.state", botId: "main", state: "running" });

    expect(await client.next((frame) => frame.kind === "ev" && frame.event.type === "tool.update")).toEqual({
      kind: "ev",
      event: { type: "tool.update", tool },
    });
    expect(await client.next((frame) => frame.kind === "ev" && frame.event.type === "turn.state")).toEqual({
      kind: "ev",
      event: { type: "turn.state", botId: "main", state: "running" },
    });
    client.close();
  });

  it("surfaces a failed prompt as a system message", async () => {
    const pool = new FakePool();
    const session = new FakeSession("main");
    session.prompt = async () => {
      throw new Error("DEEPSEEK_API_KEY is not set");
    };
    pool.sessions.set("main", session);
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: DATA_DIR,
      decideInbound,
      readHistory: () => HISTORY,
    });
    const url = (await server.listen()).replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };

    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "hi" });
    const frame = await client.next((f) => f.kind === "ev" && f.event.type === "message.end");
    if (frame.kind !== "ev" || frame.event.type !== "message.end") throw new Error("unexpected frame");
    const message: ChatMessage = frame.event.message;
    expect(message.role).toBe("system");
    expect(message.text).toContain("出错了");
    expect(message.text).toContain("未配置模型 API 密钥");
    client.close();
  });

  it("leaves a failed prompt's error in the transcript through the session notice", async () => {
    const pool = new FakePool();
    const session = new FakeSession("main");
    session.prompt = async () => {
      throw new Error("upstream 502");
    };
    const notices: string[] = [];
    let rebuiltAfterNotice: boolean | undefined;
    Object.assign(session, {
      notice: async (text: string): Promise<void> => {
        notices.push(text);
      },
      dispose: async (): Promise<void> => {
        rebuiltAfterNotice = notices.length > 0;
      },
    });
    pool.sessions.set("main", session);
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: DATA_DIR,
      decideInbound,
      readHistory: () => HISTORY,
    });
    const url = (await server.listen()).replace(/^http/, "ws") + WS_PATH;
    running = { server, pool, url, historyQueries: [] };

    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "hi" });
    for (let tries = 0; tries < 50 && rebuiltAfterNotice === undefined; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(notices).toEqual(["出错了：upstream 502"]);
    expect(rebuiltAfterNotice).toBe(true);
    client.close();
  });
});

describe("server: protocol edges", () => {
  it("answers unknown requests with ok:false", async () => {
    const { url } = await start();
    const client = await connect(url);
    client.socket.send(JSON.stringify({ id: "x1", req: { type: "nope" } }));
    const frame = await client.next((f) => f.kind === "res" && f.id === "x1");
    expect(frame).toEqual({
      kind: "res",
      id: "x1",
      ok: false,
      error: { code: "unknown_request", message: "未知请求：nope" },
    });
    client.close();
  });

  it("answers malformed frames with bad_request", async () => {
    const { url } = await start();
    const client = await connect(url);
    client.socket.send("not json");
    const frame = await client.next((f) => f.kind === "res");
    expect(frame.kind === "res" && frame.ok === false && frame.error.code).toBe("bad_request");
    client.close();
  });

  it("requires ?token= when PIBOT_TOKEN is set", async () => {
    const { url } = await start({ token: "s3cret" });

    const denied = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.on("unexpected-response", (_request, response) => {
        resolve(response.statusCode ?? 0);
        socket.terminate();
      });
      socket.on("open", () => {
        socket.close();
        reject(new Error("handshake should have been rejected"));
      });
      socket.on("error", () => {
        // ws also emits error after unexpected-response on some versions.
      });
    });
    expect(denied).toBe(401);

    const client = await connect(`${url}?token=s3cret`);
    const frame = await client.request({ type: "bots.list" });
    expect(frame.kind === "res" && frame.ok).toBe(true);
    client.close();
  });

  it("rejects a foreign Origin or another local port and accepts its own page", async () => {
    const { url } = await start({ token: "s3cret" });
    const ownOrigin = new URL(url.replace(/^ws/, "http")).origin;
    const refuses = (origin: string) => new Promise<boolean>((resolve) => {
      const socket = new WebSocket(`${url}?token=s3cret`, { headers: { Origin: origin } });
      socket.on("open", () => {
        socket.close();
        resolve(false);
      });
      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode === 401 || response.statusCode === 403);
      });
      socket.on("error", () => resolve(true));
    });
    expect(await refuses("http://127.0.0.1:1")).toBe(true);
    const rejected = await new Promise<boolean>((resolve) => {
      const socket = new WebSocket(`${url}?token=s3cret`, { headers: { Origin: "https://evil.example" } });
      socket.on("open", () => {
        socket.close();
        resolve(false);
      });
      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode === 401 || response.statusCode === 403);
      });
      socket.on("error", () => resolve(true));
    });
    expect(rejected).toBe(true);

    const accepted = await new Promise<boolean>((resolve, reject) => {
      const socket = new WebSocket(`${url}?token=s3cret`, { headers: { Origin: ownOrigin } });
      socket.on("open", () => {
        socket.close();
        resolve(true);
      });
      socket.on("error", reject);
    });
    expect(accepted).toBe(true);
  });

  it("refuses reset while a turn is running", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    const runtime = await pool.getOrCreate("main");
    const session = runtime.session as FakeSession;
    session.running = true;
    const frame = await client.request({ type: "chat.reset", botId: "main" });
    expect(frame).toMatchObject({ kind: "res", ok: false, error: { code: "conflict" } });
    client.close();
  });
});

describe("server: inbox and compact", () => {
  it("queues a busy chat.send then marks it delivered without showing a steer prefix", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "第一条" });
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.running = true;
    pool.emit("main", { type: "turn.state", botId: "main", state: "running" });

    const send = client.request({ type: "chat.send", botId: "main", text: "插一句", clientId: "c-steer" });
    const queued = await client.next(
      (frame) =>
        frame.kind === "ev" &&
        frame.event.type === "message.start" &&
        frame.event.message.delivery === "queued",
    );
    expect(queued.kind === "ev" && queued.event.type === "message.start" && queued.event.message.text).toBe("插一句");
    expect(
      queued.kind === "ev" &&
        queued.event.type === "message.start" &&
        queued.event.message.text.includes("用户插话"),
    ).toBe(false);
    await send;
    expect(session.steers).toEqual(["插一句"]);

    pool.emit("main", {
      type: "message.start",
      message: { id: "pi-u", botId: "main", role: "user", text: "插一句", createdAt: 1 },
    });
    const delivered = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "message.delivery",
    );
    expect(delivered).toMatchObject({
      kind: "ev",
      event: { type: "message.delivery", botId: "main", state: "delivered", clientId: "c-steer" },
    });
    client.close();
  });

  it("delivers two queued messages in order without losing either", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "开始" });
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.running = true;
    pool.emit("main", { type: "turn.state", botId: "main", state: "running" });

    await client.request({ type: "chat.send", botId: "main", text: "第一句插话", clientId: "c-1" });
    await client.request({ type: "chat.send", botId: "main", text: "第二句插话", clientId: "c-2" });
    const firstQueued = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "message.start" && frame.event.message.clientId === "c-1",
    );
    const secondQueued = await client.next(
      (frame) => frame.kind === "ev" && frame.event.type === "message.start" && frame.event.message.clientId === "c-2",
    );
    const idOf = (frame: ServerFrame): string =>
      frame.kind === "ev" && frame.event.type === "message.start" ? frame.event.message.id : "";

    for (const [id, text] of [
      ["pi-1", "第一句插话"],
      ["pi-2", "第二句插话"],
    ] as const) {
      const message = { id, botId: "main", role: "user" as const, text, createdAt: 2 };
      pool.emit("main", { type: "message.start", message });
      pool.emit("main", { type: "message.end", botId: "main", messageId: id, message });
    }
    const first = await client.next((frame) => frame.kind === "ev" && frame.event.type === "message.delivery");
    const second = await client.next((frame) => frame.kind === "ev" && frame.event.type === "message.delivery");
    expect(first).toMatchObject({ event: { messageId: idOf(firstQueued), clientId: "c-1", state: "delivered" } });
    expect(second).toMatchObject({ event: { messageId: idOf(secondQueued), clientId: "c-2", state: "delivered" } });
    // pi's own copies of the steered user messages never show up as extra bubbles
    await expect(
      client.next(
        (frame) => frame.kind === "ev" && frame.event.type === "message.start" && frame.event.message.id.startsWith("pi-"),
      ),
    ).rejects.toThrow("timed out");
    client.close();
  });

  it("passes the correlation ID through prompt, steer and follow-up delivery", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "重复", clientId: "c1" });
    const session = pool.sessions.get("main")!;
    session.running = true;
    await client.request({ type: "chat.send", botId: "main", text: "重复", clientId: "c2" });
    session.compacting = true;
    await client.request({ type: "chat.send", botId: "main", text: "重复", clientId: "c3" });
    expect(session.sentClientIds).toEqual([{ via: "prompt", clientId: "c1" }, { via: "steer", clientId: "c2" }, { via: "followUp", clientId: "c3" }]);
    client.close();
  });

  it("hands the session the stored original along with the image, so the echo and history show it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-media-"));
    try {
      mkdirSync(join(dataDir, "media"));
      writeFileSync(join(dataDir, "media", "cat.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const { url, pool } = await start({ dataDir, imageModel: true });
      const client = await connect(url);
      const photo = { kind: "image" as const, url: "/api/media/cat.png", name: "猫.png", mimeType: "image/png" };
      const frame = await client.request({ type: "chat.send", botId: "main", text: "看看", attachments: [photo] });
      expect(frame).toMatchObject({ kind: "res", ok: true });
      const session = pool.sessions.get("main");
      expect(session?.prompts).toEqual(["看看"]);
      expect(session?.sentAttachments).toEqual([[photo]]);
      client.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("hands the session a sent video without image content, even on a text-only model", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    const clip = { kind: "video" as const, url: "/api/media/clip.mp4", name: "clip.mp4", mimeType: "video/mp4" };
    const frame = await client.request({ type: "chat.send", botId: "main", text: "", attachments: [clip] });
    expect(frame).toMatchObject({ kind: "res", ok: true });
    const session = pool.sessions.get("main");
    expect(session?.prompts).toEqual([""]);
    expect(session?.sentAttachments).toEqual([[clip]]);
    client.close();
  });

  it("queues chat.send while compacting instead of prompting", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await pool.getOrCreate("main");
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.compacting = true;
    const frame = await client.request({ type: "chat.send", botId: "main", text: "压缩时发" });
    expect(frame).toMatchObject({ kind: "res", ok: true, result: { type: "ack" } });
    expect(session.prompts).toEqual([]);
    expect(session.followUps).toEqual(["压缩时发"]);
    client.close();
  });

  it("allows chat.compact while running without aborting, and refuses while compacting", async () => {
    const { url, pool } = await start();
    const client = await connect(url);
    await client.request({ type: "chat.send", botId: "main", text: "忙" });
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.running = true;
    const whileRunning = await client.request({ type: "chat.compact", botId: "main" });
    expect(whileRunning).toMatchObject({ kind: "res", ok: true, result: { type: "ack" } });
    expect(session.compactCalls).toBe(1);
    expect(session.aborts).toBe(0);

    session.compacting = true;
    const whileCompacting = await client.request({ type: "chat.compact", botId: "main" });
    expect(whileCompacting).toMatchObject({
      kind: "res",
      ok: false,
      error: { code: "conflict" },
    });
    session.compacting = false;
    session.running = false;
    const ok = await client.request({ type: "chat.compact", botId: "main" });
    expect(ok).toMatchObject({ kind: "res", ok: true, result: { type: "ack" } });
    expect(session.compactCalls).toBe(2);
    client.close();
  });

  it("returns the live plan on chat.history", async () => {
    const { url, pool } = await start();
    await pool.getOrCreate("main");
    const session = pool.sessions.get("main");
    if (session === undefined) throw new Error("session missing");
    session.plan = [{ id: "1", text: "修 bug", status: "in_progress" }];
    const client = await connect(url);
    const frame = await client.request({ type: "chat.history", botId: "main" });
    expect(frame.kind === "res" && frame.ok && frame.result.type === "chat.history" && frame.result.plan).toEqual([
      { id: "1", text: "修 bug", status: "in_progress" },
    ]);
    client.close();
  });
});
