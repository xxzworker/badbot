import { WS_PATH, type Attachment, type BotId, type ChatMessage, type ClientRequest, type PlanItem, type ServerEvent, type ServerFrame } from "@pibot/protocol";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BOT } from "./config.js";
import type {
  BotRuntimeLike,
  BotSessionLike,
  BusyState,
  DecideInbound,
  HistoryPage,
  InboxMessageLike,
  InboxRepoLike,
  InboxStatus,
  ReadHistory,
  PromptImage,
  SessionPoolLike,
} from "./contracts.js";
import { createPibotServer, INBOX_INTERRUPTED_NOTICE, type PibotServer } from "./server.js";

/**
 * M1.9 durable inbox: a restart must replay what the previous process owed and
 * say once that the interrupted turn is gone. These tests drive the real
 * server with fake sessions and an in-memory stand-in for the SQLite repo.
 */

const DATA_DIR = "/tmp/pibot-test-data";
const HISTORY: HistoryPage = { messages: [], tools: [], hasMore: false };

class FakeSession implements BotSessionLike {
  readonly botId: BotId;
  running = false;
  compacting = false;
  plan: PlanItem[] = [];
  prompts: string[] = [];
  steers: string[] = [];
  followUps: string[] = [];
  promptOptions: Array<Parameters<BotSessionLike["prompt"]>[1]> = [];
  followUpAttachments: Array<Attachment[] | undefined> = [];
  aborts = 0;
  private readonly listeners = new Set<(event: ServerEvent) => void>();

  constructor(botId: BotId, private readonly log: string[]) {
    this.botId = botId;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** When set, prompt waits on it, like a reply stuck on an approval card. */
  hold: Promise<void> | undefined;

  async prompt(text: string, options?: Parameters<BotSessionLike["prompt"]>[1]): Promise<void> {
    this.prompts.push(text);
    this.promptOptions.push(options);
    this.log.push(`prompt:${text}`);
    if (this.hold !== undefined) await this.hold;
    this.deliver(text);
  }

  async steer(text: string): Promise<void> {
    this.steers.push(text);
    // A busy session queues the message; pi only echoes it at the next boundary.
    if (this.running) return;
    this.deliver(text);
  }

  /** When set, followUp waits on it first, like core's followUp waiting out a compaction. */
  compactionDone: Promise<void> | undefined;

  async followUp(text: string, _images?: PromptImage[], attachments?: Attachment[]): Promise<void> {
    this.followUps.push(text);
    this.followUpAttachments.push(attachments);
    this.log.push(`followUp:${text}`);
    if (this.compactionDone !== undefined) await this.compactionDone;
    if (this.running) return;
    this.deliver(text);
  }

  async abort(): Promise<void> {
    this.aborts += 1;
  }

  /** An aborted turn settles without ever echoing the queued follow-up. */
  settle(): void {
    for (const listener of [...this.listeners]) {
      listener({ type: "turn.state", botId: this.botId, state: "idle" });
    }
  }

  /** pi finally runs a message it kept queued after an aborted turn. */
  echo(text: string): void {
    this.deliver(text);
  }

  async compact(): Promise<void> {
    // nothing to compact
  }

  getPlan(): PlanItem[] {
    return this.plan;
  }

  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.listeners.clear();
  }

  /** pi echoes the user message, ends it, then settles the turn. */
  private deliver(text: string): void {
    const message: ChatMessage = {
      id: `u-${text}`,
      botId: this.botId,
      role: "user",
      text,
      createdAt: Date.now(),
    };
    const events: ServerEvent[] = [
      { type: "message.start", message },
      { type: "message.end", botId: this.botId, messageId: message.id, message },
      { type: "turn.state", botId: this.botId, state: "idle" },
    ];
    for (const event of events) {
      for (const listener of [...this.listeners]) listener(event);
    }
  }
}

class FakePool implements SessionPoolLike {
  readonly sessions = new Map<BotId, FakeSession>();
  private readonly listeners = new Set<(botId: BotId, event: ServerEvent) => void>();

  constructor(private readonly log: string[]) {}

  get(botId: BotId): BotRuntimeLike | undefined {
    const session = this.sessions.get(botId);
    return session === undefined ? undefined : this.runtime(session);
  }

  async getOrCreate(botId: BotId): Promise<BotRuntimeLike> {
    const existing = this.sessions.get(botId);
    if (existing !== undefined) return this.runtime(existing);
    const session = new FakeSession(botId, this.log);
    this.sessions.set(botId, session);
    session.subscribe((event) => {
      for (const listener of this.listeners) listener(botId, event);
    });
    return this.runtime(session);
  }

  subscribe(listener: (botId: BotId, event: ServerEvent) => void): () => void {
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

/** In-memory stand-in for core's InboxRepo; the SQL semantics are unit-tested there. */
class FakeInbox implements InboxRepoLike {
  readonly rows: InboxMessageLike[] = [];

  create(input: Parameters<InboxRepoLike["create"]>[0]): InboxMessageLike {
    const createdAt = input.createdAt ?? Date.now();
    const row: InboxMessageLike = {
      id: input.id,
      botId: input.botId,
      kind: "user",
      text: input.text,
      attachments: input.attachments ?? null,
      clientId: input.clientId ?? null,
      origin: null,
      status: input.status ?? "queued",
      createdAt,
      updatedAt: createdAt,
    };
    this.rows.push(row);
    return row;
  }

  get(id: string): InboxMessageLike | undefined {
    return this.rows.find((row) => row.id === id);
  }

  listByBot(botId: string): InboxMessageLike[] {
    return this.rows.filter((row) => row.botId === botId);
  }

  listQueued(botId: string): InboxMessageLike[] {
    return this.rows
      .filter((row) => row.botId === botId && row.status === "queued")
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  listByStatus(botId: string, status: InboxStatus): InboxMessageLike[] {
    return this.rows
      .filter((row) => row.botId === botId && row.status === status)
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  botsWithStatus(status: InboxStatus): string[] {
    const bots: string[] = [];
    for (const row of this.rows) {
      if (row.status === status && !bots.includes(row.botId)) bots.push(row.botId);
    }
    return bots;
  }

  setStatus(id: string, status: InboxStatus, updatedAt = Date.now()): boolean {
    const row = this.get(id);
    if (row === undefined) return false;
    row.status = status;
    row.updatedAt = updatedAt;
    return true;
  }

  interruptRunning(updatedAt = Date.now()): string[] {
    const bots = this.botsWithStatus("running");
    for (const row of this.rows) {
      if (row.status !== "running") continue;
      row.status = "interrupted";
      row.updatedAt = updatedAt;
    }
    return bots;
  }

  settleRunning(botId: string, status: "done" | "failed", updatedAt = Date.now()): number {
    let changed = 0;
    for (const row of this.rows) {
      if (row.botId !== botId || row.status !== "running") continue;
      row.status = status;
      row.updatedAt = updatedAt;
      changed += 1;
    }
    return changed;
  }

  pruneSettled(before: number): number {
    let removed = 0;
    for (let index = this.rows.length - 1; index >= 0; index -= 1) {
      const row = this.rows[index];
      if (row === undefined) continue;
      if (row.createdAt >= before) continue;
      if (row.status !== "done" && row.status !== "failed" && row.status !== "interrupted") continue;
      this.rows.splice(index, 1);
      removed += 1;
    }
    return removed;
  }
}

/** Busy bot -> follow-up; idle bot -> prompt (matches core's default router). */
const decideInbound: DecideInbound = (input, state, mode) => {
  if (!state.running) {
    return state.compacting ? { action: "follow_up", reason: "compacting" } : { action: "prompt", reason: "idle" };
  }
  if (input.kind !== "user") return { action: "follow_up", reason: "autonomous" };
  if (mode === "queue") return { action: "follow_up", reason: "queue" };
  return { action: "follow_up", reason: "steer" };
};

const readHistory: ReadHistory = () => HISTORY;

interface Harness {
  server: PibotServer;
  pool: FakePool;
  inbox: FakeInbox;
  log: string[];
  events: ServerEvent[];
  wsUrl: string;
}

const harnesses: Harness[] = [];

async function startHarness(
  inbox = new FakeInbox(),
  history: HistoryPage | ReadHistory = HISTORY,
  decide: DecideInbound = decideInbound,
): Promise<Harness> {
  const log: string[] = [];
  const events: ServerEvent[] = [];
  const pool = new FakePool(log);
  const server = await createPibotServer({
    pool,
    bots: [DEFAULT_BOT],
    dataDir: DATA_DIR,
    decideInbound: decide,
    readHistory: typeof history === "function" ? history : () => history,
    inbox,
    appendSessionNotice: (input) => {
      log.push(`notice:${input.botId}:${input.text}`);
    },
    onEvent: (event) => {
      events.push(event);
    },
  });
  const base = await server.listen();
  const harness: Harness = {
    server,
    pool,
    inbox,
    log,
    events,
    wsUrl: `${base.replace(/^http/, "ws")}${WS_PATH}`,
  };
  harnesses.push(harness);
  return harness;
}

async function stop(harness: Harness): Promise<void> {
  const index = harnesses.indexOf(harness);
  if (index !== -1) harnesses.splice(index, 1);
  await harness.server.close();
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.server.close();
});

/** Minimal WS client: send chat.send and wait for its matching ack. */
class Client {
  private readonly socket: WebSocket;
  private readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<{ id: string; resolve: (frame: ServerFrame) => void }> = [];
  private counter = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      const index = this.waiters.findIndex(
        (waiter) => frame.kind === "res" && frame.id === waiter.id,
      );
      if (index === -1) {
        this.frames.push(frame);
        return;
      }
      const [waiter] = this.waiters.splice(index, 1);
      waiter?.resolve(frame);
    });
  }

  static async connect(url: string): Promise<Client> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.on("open", () => resolve());
      socket.on("error", reject);
    });
    return new Client(socket);
  }

  async send(text: string): Promise<void> {
    const frame = await this.request({ type: "chat.send", botId: "main", text });
    expect(frame.kind === "res" && frame.ok).toBe(true);
  }

  async request(req: ClientRequest): Promise<ServerFrame> {
    this.counter += 1;
    const id = `req-${this.counter}`;
    return new Promise<ServerFrame>((resolve) => {
      this.waiters.push({ id, resolve });
      this.socket.send(JSON.stringify({ id, req }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

describe("inbox: restart recovery", () => {
  it("preserves non-image attachments on both the first replay and later follow-ups", async () => {
    const inbox = new FakeInbox();
    const attachments: Attachment[] = [
      { kind: "file", url: "/api/v1/media/report.pdf", name: "report.pdf" },
      { kind: "video", url: "/api/v1/media/clip.mp4", name: "clip.mp4" },
    ];
    inbox.create({ id: "first", botId: "main", text: "读文件", attachments, createdAt: 1 });
    inbox.create({ id: "second", botId: "main", text: "再看一次", attachments, createdAt: 2 });
    const harness = await startHarness(inbox);
    await harness.server.recoverInbox();

    const session = harness.pool.sessions.get("main");
    expect(session?.promptOptions).toEqual([{ attachments, clientId: "first" }]);
    expect(session?.followUpAttachments).toEqual([attachments]);
    expect(inbox.rows.map((row) => row.status)).toEqual(["done", "done"]);
  });

  it("replays queued follow-ups once, in order, without a stale queued bubble", async () => {
    const inbox = new FakeInbox();
    const first = await startHarness(inbox);
    const bot = await first.pool.getOrCreate("main");
    if (!(bot.session instanceof FakeSession)) throw new Error("unexpected session");
    bot.session.running = true; // busy: both sends queue behind the running turn

    const client = await Client.connect(first.wsUrl);
    await client.send("一");
    await client.send("二");
    client.close();

    expect(inbox.rows.map((row) => [row.text, row.status])).toEqual([
      ["一", "queued"],
      ["二", "queued"],
    ]);

    // Crash: no idle event ever reaches the first process.
    await stop(first);

    const second = await startHarness(inbox);
    await second.server.recoverInbox();

    const restarted = second.pool.sessions.get("main");
    expect(restarted?.prompts).toEqual(["一"]);
    expect(restarted?.followUps).toEqual(["二"]);
    expect(inbox.rows.map((row) => row.status)).toEqual(["done", "done"]);

    // pi wrote each replayed message exactly once, never as a "queued" bubble.
    const userStarts = second.events.flatMap((event) =>
      event.type === "message.start" && event.message.role === "user" ? [event.message] : [],
    );
    expect(userStarts.map((message) => message.text)).toEqual(["一", "二"]);
    expect(userStarts.some((message) => message.delivery === "queued")).toBe(false);

    // A later recovery with an empty queue delivers nothing again.
    await second.server.recoverInbox();
    expect(restarted?.prompts).toEqual(["一"]);
    expect(restarted?.followUps).toEqual(["二"]);
  });

  it("replays each bot's queue without waiting for another bot's reply", async () => {
    // Protects recovery from one bot stuck on an approval card holding up every other bot.
    const inbox = new FakeInbox();
    inbox.create({ id: "a1", botId: "main", text: "等确认", createdAt: 1 });
    inbox.create({ id: "b1", botId: "other", text: "你好", createdAt: 2 });
    const harness = await startHarness(inbox);
    const main = await harness.pool.getOrCreate("main");
    if (!(main.session instanceof FakeSession)) throw new Error("unexpected session");
    main.session.hold = new Promise<void>(() => undefined);

    void harness.server.recoverInbox();

    await waitFor(() => harness.pool.sessions.get("other")?.prompts.length === 1);
    expect(main.session.prompts).toEqual(["等确认"]);
  });

  it("turns a running row into exactly one interrupted notice before replaying", async () => {
    const inbox = new FakeInbox();
    inbox.create({ id: "killed", botId: "main", text: "上一轮", status: "running", createdAt: 1 });
    inbox.create({ id: "queued", botId: "main", text: "还在排队", status: "queued", createdAt: 2 });

    const harness = await startHarness(inbox);
    await harness.server.recoverInbox();

    expect(inbox.get("killed")?.status).toBe("interrupted");
    expect(harness.log).toEqual([`notice:main:${INBOX_INTERRUPTED_NOTICE}`, "prompt:还在排队"]);

    // A later start finds nothing running: the owner is not told twice.
    await harness.server.recoverInbox();
    expect(harness.log.filter((entry) => entry.startsWith("notice:"))).toHaveLength(1);
  });

  it("settles only the client identity actually written, even when text is repeated", async () => {
    const inbox = new FakeInbox();
    inbox.create({ id: "first", clientId: "c1", botId: "main", text: "", status: "sending", createdAt: 1 });
    inbox.create({ id: "second", clientId: "c2", botId: "main", text: "", status: "sending", createdAt: 1 });
    const harness = await startHarness(inbox, { messages: [{ id: "u1", clientId: "c1", botId: "main", role: "user", text: "", createdAt: 2 }], tools: [], hasMore: false });
    await harness.server.recoverInbox();
    expect(harness.pool.sessions.get("main")?.prompts).toEqual([""]);
    expect(inbox.get("first")?.status).toBe("done");
  });

  it("does not mistake legacy equal text for proof that a new send was delivered", async () => {
    const inbox = new FakeInbox();
    inbox.create({ id: "new", clientId: "new-client", botId: "main", text: "重复", status: "sending", createdAt: 1 });
    const harness = await startHarness(inbox, { messages: [{ id: "legacy", botId: "main", role: "user", text: "重复", createdAt: 2 }], tools: [], hasMore: false });
    await harness.server.recoverInbox();
    expect(harness.pool.sessions.get("main")?.prompts).toEqual(["重复"]);
  });

  it("finds a delivered identity beyond the newest 200 messages", async () => {
    const inbox = new FakeInbox();
    inbox.create({ id: "sending", clientId: "c1", botId: "main", text: "already saved", status: "sending", createdAt: 1 });
    const queries: Parameters<ReadHistory>[0][] = [];
    const harness = await startHarness(inbox, (query) => {
      queries.push(query);
      return query.before === undefined
        ? { messages: Array.from({ length: 200 }, (_, i) => ({ id: `new-${i}`, botId: "main", role: "assistant" as const, text: "later", createdAt: 1000 })), tools: [], hasMore: true }
        : { messages: [{ id: "u1", clientId: "c1", botId: "main", role: "user", text: "already saved", createdAt: 2 }], tools: [], hasMore: false };
    });
    await harness.server.recoverInbox();
    expect(inbox.get("sending")?.status).toBe("done");
    expect(harness.pool.sessions.get("main")?.prompts).toEqual([]);
    expect(queries[1]?.before).toEqual({ createdAt: 1000, id: "new-0" });
  });

  it("deduplicates a sending row already present in the transcript", async () => {
    const inbox = new FakeInbox();
    inbox.create({ id: "sending", botId: "main", text: "已经写入", status: "sending", createdAt: 1 });
    const history: HistoryPage = {
      messages: [{ id: "u1", clientId: "sending", botId: "main", role: "user", text: "已经写入", createdAt: 2 }],
      tools: [],
      hasMore: false,
    };
    const harness = await startHarness(inbox, history);
    await harness.server.recoverInbox();
    expect(inbox.get("sending")?.status).toBe("done");
    expect(harness.pool.sessions.get("main")?.prompts).toEqual([]);
  });
});

describe("inbox: a stopped turn keeps what was queued behind it", () => {
  it("settles a follow-up when pi finally echoes it after the stop", async () => {
    const inbox = new FakeInbox();
    const harness = await startHarness(inbox);
    const bot = await harness.pool.getOrCreate("main");
    if (!(bot.session instanceof FakeSession)) throw new Error("unexpected session");
    bot.session.running = true;

    const client = await Client.connect(harness.wsUrl);
    await client.send("排队一句");
    expect(inbox.rows.map((row) => [row.text, row.status])).toEqual([["排队一句", "queued"]]);

    // Owner stops the turn before pi reaches the queued follow-up.
    bot.session.running = false;
    bot.session.settle();
    expect(inbox.rows.map((row) => row.status)).toEqual(["queued"]);

    // The next turn does not consume the stopped row's bookkeeping.
    await client.send("下一轮");
    expect(inbox.rows.map((row) => [row.text, row.status])).toEqual([
      ["排队一句", "queued"],
      ["下一轮", "done"],
    ]);

    // pi runs the kept message later; its row must settle instead of replaying.
    bot.session.echo("排队一句");
    expect(inbox.rows.map((row) => [row.text, row.status])).toEqual([
      ["排队一句", "done"],
      ["下一轮", "done"],
    ]);
    client.close();
  });

  it("settles every row and bubble of a steer that core merged into one message", async () => {
    const inbox = new FakeInbox();
    const steerWhenBusy: DecideInbound = (_input, state) =>
      state.running ? { action: "steer", reason: "steer" } : { action: "prompt", reason: "idle" };
    const harness = await startHarness(inbox, HISTORY, steerWhenBusy);
    const bot = await harness.pool.getOrCreate("main");
    if (!(bot.session instanceof FakeSession)) throw new Error("unexpected session");
    bot.session.running = true;

    const client = await Client.connect(harness.wsUrl);
    await client.send("等一下");
    await client.send("改用 JWT");
    const bubbles = harness.events.flatMap((event) =>
      event.type === "message.start" && event.message.delivery === "queued" ? [event.message.id] : [],
    );
    expect(bubbles).toHaveLength(2);

    // The merge window joined both into one steer; pi echoes it once.
    bot.session.echo("等一下\n改用 JWT");
    const delivered = harness.events.flatMap((event) =>
      event.type === "message.delivery" && event.state === "delivered" ? [event.messageId] : [],
    );
    expect(delivered).toEqual(bubbles);
    expect(inbox.rows.map((row) => [row.text, row.status])).toEqual([
      ["等一下", "done"],
      ["改用 JWT", "done"],
    ]);
    // pi's merged copy never shows up as an extra bubble.
    expect(
      harness.events.some((event) => event.type === "message.start" && event.message.text === "等一下\n改用 JWT"),
    ).toBe(false);
    client.close();
  });

  it("hands a refreshed tab the queued rows chat.history does not contain yet", async () => {
    const inbox = new FakeInbox();
    const harness = await startHarness(inbox);
    const bot = await harness.pool.getOrCreate("main");
    if (!(bot.session instanceof FakeSession)) throw new Error("unexpected session");
    bot.session.running = true;

    const client = await Client.connect(harness.wsUrl);
    await client.send("排队一句");
    const row = inbox.rows[0];
    if (row === undefined) throw new Error("inbox row missing");

    // The live queued bubble and the restored copy share one id (the row id),
    // so message.delivery can still flip it after a refresh.
    const bubble = harness.events.find(
      (event) => event.type === "message.start" && event.message.delivery === "queued",
    );
    expect(bubble).toMatchObject({ message: { id: row.id, clientId: row.clientId ?? row.id, text: "排队一句" } });

    const frame = await client.request({ type: "chat.history", botId: "main" });
    expect(frame.kind === "res" && frame.ok && frame.result.type === "chat.history" && frame.result.pending).toEqual([
      {
        id: row.id,
        clientId: row.clientId ?? row.id,
        botId: "main",
        role: "user",
        text: "排队一句",
        delivery: "queued",
        createdAt: row.createdAt,
      },
    ]);

    // Only the newest page carries them; older pages are pure transcript.
    const older = await client.request({ type: "chat.history", botId: "main", before: row.createdAt });
    expect(older.kind === "res" && older.ok && older.result.type === "chat.history" && older.result.pending).toBeUndefined();
    client.close();
  });

  it("keeps a message sent during compaction queued, never failed, and answers it afterwards", async () => {
    const inbox = new FakeInbox();
    const harness = await startHarness(inbox);
    const bot = await harness.pool.getOrCreate("main");
    if (!(bot.session instanceof FakeSession)) throw new Error("unexpected session");
    let finishCompaction: () => void = () => undefined;
    bot.session.compacting = true;
    bot.session.compactionDone = new Promise<void>((resolve) => {
      finishCompaction = resolve;
    });

    const client = await Client.connect(harness.wsUrl);
    // The ack comes back while the compaction is still running (the web client gives up after 15 s).
    await client.send("压缩时发");
    const row = inbox.rows[0];
    if (row === undefined) throw new Error("inbox row missing");
    expect(row.status).toBe("queued");
    expect(harness.events.some((event) => event.type === "message.start" && event.message.delivery === "queued")).toBe(true);

    bot.session.compacting = false;
    finishCompaction();
    // pi takes the message once the compaction ends: the bubble flips to delivered, the turn settles.
    await waitFor(() => harness.events.some((event) => event.type === "message.delivery" && event.messageId === row.id && event.state === "delivered"));
    await waitFor(() => row.status === "done");
    expect(bot.session.followUps).toEqual(["压缩时发"]);
    expect(harness.events.some((event) => event.type === "message.start" && event.message.role === "system")).toBe(false);
    client.close();
  });
});


async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
