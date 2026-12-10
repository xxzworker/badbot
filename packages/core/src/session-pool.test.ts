import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import type { BotSession } from "./bot-session.js";
import { createSessionPool, SessionPool } from "./session-pool.js";

class FakeSession implements BotSession {
  readonly botId: string;
  running = false;
  prompts: string[] = [];
  steers: string[] = [];
  followUps: string[] = [];
  aborts = 0;
  disposed = false;
  private readonly listeners = new Set<(event: ServerEvent) => void>();

  constructor(botId: string, private readonly transcript?: string[]) {
    this.botId = botId;
  }

  get isRunning(): boolean {
    return this.running;
  }

  compacting = false;
  pendingJobResults = false;

  hasPendingJobResults(): boolean {
    return this.pendingJobResults;
  }

  async compact(): Promise<void> {
    this.compacting = true;
    this.compacting = false;
  }

  getPlan(): never[] {
    return [];
  }

  getActivity(): null {
    return null;
  }

  getContextUsage(): undefined {
    return undefined;
  }

  emit(event: ServerEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  setRunning(running: boolean): void {
    this.running = running;
    this.emit({ type: "turn.state", botId: this.botId, state: running ? "running" : "idle" });
  }

  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
    this.transcript?.push(text);
  }

  async steer(text: string): Promise<void> {
    this.steers.push(text);
  }

  async followUp(text: string): Promise<void> {
    this.followUps.push(text);
  }

  async setModel(_modelId: string): Promise<void> {
    // Fake sessions do not talk to pi.
  }

  async abort(): Promise<void> {
    this.aborts += 1;
  }

  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
  }
}

function setup() {
  const created: FakeSession[] = [];
  const pool = createSessionPool({
    createSession: async (botId) => {
      const session = new FakeSession(botId);
      created.push(session);
      return session;
    },
  });
  return { pool, created };
}

describe("SessionPool", () => {
  it("creates a session lazily and reuses it", async () => {
    const { pool, created } = setup();
    expect(pool.get("main")).toBeUndefined();
    const first = await pool.getOrCreate("main");
    const second = await pool.getOrCreate("main");
    expect(created).toHaveLength(1);
    expect(first.session).toBe(second.session);
    expect(pool.get("main")?.session).toBe(first.session);
    expect(pool.ids()).toEqual(["main"]);
  });

  it("shares one creation across concurrent callers", async () => {
    const { pool, created } = setup();
    const [a, b, c] = await Promise.all([
      pool.getOrCreate("main"),
      pool.getOrCreate("main"),
      pool.getOrCreate("main"),
    ]);
    expect(created).toHaveLength(1);
    expect(a.session).toBe(b.session);
    expect(b.session).toBe(c.session);
  });

  it("derives BusyState from turn.state events", async () => {
    const { pool } = setup();
    const bot = await pool.getOrCreate("main");
    expect(bot.busyState()).toEqual({ running: false, activeJobs: 0, compacting: false });

    (bot.session as FakeSession).setRunning(true);
    expect(bot.busyState()).toEqual({ running: true, activeJobs: 0, compacting: false });

    (bot.session as FakeSession).compacting = true;
    expect(bot.busyState()).toEqual({ running: true, activeJobs: 0, compacting: true });

    (bot.session as FakeSession).setRunning(false);
    (bot.session as FakeSession).compacting = false;
    expect(bot.busyState()).toEqual({ running: false, activeJobs: 0, compacting: false });
  });

  it("reports session preparation as busy before the first turn.state event", async () => {
    const { pool } = setup();
    const bot = await pool.getOrCreate("main");
    (bot.session as FakeSession).running = true;
    expect(bot.busyState().running).toBe(true);
    await pool.disposeAll();
  });

  it("does not forward room-scoped activity, turn, or job events into the private chat", async () => {
    const { pool } = setup();
    const seen: ServerEvent[] = [];
    pool.subscribe((_botId, event) => seen.push(event));
    const bot = await pool.getOrCreate("main");
    const session = bot.session as FakeSession;
    session.emit({
      type: "bot.activity",
      botId: "main",
      activity: { kind: "tool", label: "正在运行 bash", roomId: "team", since: 1 },
    });
    session.emit({ type: "turn.state", botId: "main", roomId: "team", state: "running" });
    session.emit({
      type: "job.update",
      job: {
        id: "j1",
        botId: "main",
        roomId: "team",
        kind: "agent",
        title: "调研",
        status: "running",
        startedAt: 1,
      },
    });
    session.emit({ type: "bot.activity", botId: "main", activity: { kind: "thinking", label: "思考中", since: 2 } });
    expect(seen).toEqual([
      { type: "bot.activity", botId: "main", activity: { kind: "thinking", label: "思考中", since: 2 } },
    ]);
    expect(bot.busyState().running).toBe(true);
  });

  it("forwards every session event with the bot id", async () => {
    const { pool } = setup();
    const seen: [string, ServerEvent][] = [];
    const unsubscribe = pool.subscribe((botId, event) => seen.push([botId, event]));
    const bot = await pool.getOrCreate("main");
    (bot.session as FakeSession).emit({ type: "message.delta", botId: "main", messageId: "m1", textDelta: "hi" });
    expect(seen).toEqual([["main", { type: "message.delta", botId: "main", messageId: "m1", textDelta: "hi" }]]);
    unsubscribe();
    (bot.session as FakeSession).emit({ type: "turn.state", botId: "main", state: "idle" });
    expect(seen).toHaveLength(1);
  });

  it("disposes a bot and forgets it", async () => {
    const { pool, created } = setup();
    const bot = await pool.getOrCreate("main");
    await pool.dispose("main");
    expect(created[0]?.disposed).toBe(true);
    expect(pool.get("main")).toBeUndefined();
    await pool.dispose("main");
    expect(created[0]?.disposed).toBe(true);
  });

  it("disposes everything", async () => {
    const { pool, created } = setup();
    await pool.getOrCreate("a");
    await pool.getOrCreate("b");
    await pool.disposeAll();
    expect(created.every((session) => session.disposed)).toBe(true);
    expect(pool.ids()).toEqual([]);
  });

  it("does not leave a zombie when creation fails", async () => {
    const createSession = vi.fn(async () => {
      throw new Error("boom");
    });
    const pool = new SessionPool({ createSession });
    await expect(pool.getOrCreate("main")).rejects.toThrow("boom");
    expect(pool.get("main")).toBeUndefined();
    await pool.dispose("main");
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("evicts an idle session and rebuilds it on the next message", async () => {
    let now = 0;
    const transcript: string[] = [];
    const { created, pool } = setupWithEviction(() => now, undefined, undefined, undefined, transcript);
    const first = await pool.getOrCreate("main");
    await first.session.prompt("第一条");
    now = 101;
    await pool.sweep();
    expect(created[0]?.disposed).toBe(true);
    expect(pool.get("main")).toBeUndefined();

    const second = await pool.getOrCreate("main");
    expect(second.session).not.toBe(first.session);
    expect(created).toHaveLength(2);
    await second.session.prompt("第二条");
    expect(transcript).toEqual(["第一条", "第二条"]);
    expect((second.session as FakeSession).prompts).toEqual(["第二条"]);
  });

  it("keeps a session that became busy while an earlier eviction was disposing", async () => {
    let now = 0;
    const { pool } = setupWithEviction(() => now);
    const first = (await pool.getOrCreate("first")).session as FakeSession;
    const second = (await pool.getOrCreate("second")).session as FakeSession;
    let release = (): void => undefined;
    const disposing = new Promise<void>((resolve) => { release = resolve; });
    first.dispose = async () => { await disposing; };
    now = 101;
    const sweep = pool.sweep();
    second.setRunning(true);
    release();
    await sweep;
    expect(second.disposed).toBe(false);
    expect(pool.get("second")?.session).toBe(second);
    expect(pool.stats().evictionsSinceBoot).toBe(1);
    await pool.disposeAll();
  });

  it.each([
    "running",
    "active job",
    "pending approval",
    "room speaking",
    "queued inbox row",
    "pending job results",
  ])("keeps an idle session while %s is active", async (condition) => {
    let now = 0;
    const state = { running: false, jobs: 0, approval: false, speaking: false, queued: false };
    const { pool, created } = setupWithEviction(
      () => now,
      () => state.jobs,
      () => state.approval,
      () => state.speaking,
      undefined,
      () => state.queued,
    );
    const bot = await pool.getOrCreate("main");
    if (condition === "running") {
      (bot.session as FakeSession).setRunning(true);
    } else if (condition === "active job") {
      state.jobs = 1;
    } else if (condition === "pending approval") {
      state.approval = true;
    } else if (condition === "room speaking") {
      state.speaking = true;
    } else if (condition === "pending job results") {
      (bot.session as FakeSession).pendingJobResults = true;
    } else {
      state.queued = true;
    }
    now = 101;
    await pool.sweep();
    expect(created[0]?.disposed).toBe(false);
    await pool.disposeAll();
  });

  it("stops the sweep timer when all sessions are disposed", async () => {
    const clear = vi.spyOn(globalThis, "clearInterval");
    const { pool } = setupWithEviction(() => 0);
    await pool.getOrCreate("main");
    await pool.disposeAll();
    expect(clear).toHaveBeenCalled();
    clear.mockRestore();
  });
});

function setupWithEviction(
  now: () => number,
  activeJobs?: (botId: string) => number,
  hasPendingApproval?: (botId: string) => boolean,
  isSpeakingInRoom?: (botId: string) => boolean,
  transcript?: string[],
  hasQueuedInbox?: (botId: string) => boolean,
) {
  const created: FakeSession[] = [];
  const pool = createSessionPool({
    createSession: async (botId) => {
      const session = new FakeSession(botId, transcript);
      created.push(session);
      return session;
    },
    idleTimeoutMs: 100,
    sweepIntervalMs: 10_000,
    now,
    ...(activeJobs !== undefined ? { activeJobs } : {}),
    ...(hasPendingApproval !== undefined ? { hasPendingApproval } : {}),
    ...(isSpeakingInRoom !== undefined ? { isSpeakingInRoom } : {}),
    ...(hasQueuedInbox !== undefined ? { hasQueuedInbox } : {}),
  });
  return { pool, created };
}
