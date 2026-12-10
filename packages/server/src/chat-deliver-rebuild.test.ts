import type { PendingJobBatch } from "@pibot/core";
import type { ServerEvent } from "@pibot/protocol";
import { decideInbound } from "@pibot/core";
import { describe, expect, it } from "vitest";
import type { BotRuntimeLike, InboxRepoLike, SessionPoolLike } from "./contracts.js";
import type { BotConfig } from "./config.js";
import type { ChatDependencies, PendingInbound, PendingSteer } from "./chat.js";
import { createChatDeliver, LOST_TO_REBUILD_NOTICE } from "./chat-deliver.js";
import { createChatMedia } from "./chat-media.js";

const BOT = "main";
const CONFIG: BotConfig = { id: BOT, name: "管家" };

/**
 * A session whose queued follow-ups resolve without reaching the model when it is disposed,
 * like session-runtime's `if (disposed) return` while a message waits for its place.
 */
class WaitingSession {
  readonly botId = BOT;
  readonly isRunning = true;
  readonly compacting = false;
  readonly followUps: string[] = [];
  readonly notices: string[] = [];
  readonly deliveredJobBatches: PendingJobBatch[] = [];
  pendingJobBatch: PendingJobBatch | undefined;
  failPrompt: Error | undefined;
  /** steer throws this, like a steer still being merged when the turn is stopped */
  failSteer: Error | undefined;
  /** prompt waits for this before it ends or throws failPrompt */
  promptGate: Promise<void> | undefined;
  private readonly waiting: Array<() => void> = [];
  /** follow-ups resolve at once: the message reached pi's queue */
  delivers = false;

  async prompt(): Promise<void> {
    if (this.promptGate !== undefined) await this.promptGate;
    if (this.failPrompt !== undefined) throw this.failPrompt;
    return undefined;
  }

  takePendingJobBatch(): PendingJobBatch | undefined {
    const batch = this.pendingJobBatch;
    this.pendingJobBatch = undefined;
    return batch;
  }

  async deliverJobBatch(batch: PendingJobBatch): Promise<void> {
    this.deliveredJobBatches.push(batch);
    batch.resolve();
  }

  async steer(text: string): Promise<void> {
    if (this.failSteer !== undefined) throw this.failSteer;
    return this.followUp(text);
  }

  async followUp(text: string): Promise<void> {
    this.followUps.push(text);
    if (this.delivers) return;
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  async abort(): Promise<void> {
    return undefined;
  }

  async notice(text: string): Promise<void> {
    this.notices.push(text);
  }

  subscribe(): () => void {
    return () => undefined;
  }

  async dispose(): Promise<void> {
    if (this.pendingJobBatch !== undefined) {
      const batch = this.pendingJobBatch;
      this.pendingJobBatch = undefined;
      batch.reject(new Error("会话已关闭，结果下次启动时再送。"));
    }
    for (const release of this.waiting.splice(0)) release();
  }
}

function setup(options: { mode: "steer" | "queue"; nextSessionDelivers: boolean }) {
  const sessions: WaitingSession[] = [new WaitingSession()];
  let current: WaitingSession | undefined = sessions[0];
  const runtimeOf = (session: WaitingSession): BotRuntimeLike => ({
    botId: BOT,
    session,
    busyState: () => ({ running: session.isRunning, activeJobs: 0, compacting: false }),
  });
  const pool: SessionPoolLike = {
    get: () => (current === undefined ? undefined : runtimeOf(current)),
    getOrCreate: async () => {
      if (current === undefined) {
        current = new WaitingSession();
        current.delivers = options.nextSessionDelivers;
        sessions.push(current);
      }
      return runtimeOf(current);
    },
    subscribe: () => () => undefined,
    dispose: async () => {
      const old = current;
      current = undefined;
      await old?.dispose();
    },
    disposeAll: async () => undefined,
  };
  const rows: Array<{ id: string; status: string; clientId: string | null }> = [];
  const inbox: InboxRepoLike = {
    create: (input) => {
      rows.push({ id: input.id, status: input.status ?? "queued", clientId: input.clientId ?? null });
      return {
        id: input.id,
        botId: input.botId,
        kind: "user",
        text: input.text,
        attachments: null,
        clientId: input.clientId ?? null,
        origin: null,
        status: input.status ?? "queued",
        createdAt: 1,
        updatedAt: 1,
      };
    },
    listQueued: () =>
      rows
        .filter((row) => row.status === "queued")
        .map((row) => ({
          id: row.id,
          botId: BOT,
          kind: "user",
          text: "",
          attachments: null,
          clientId: row.clientId,
          origin: null,
          status: "queued" as const,
          createdAt: 1,
          updatedAt: 1,
        })),
    botsWithStatus: () => [],
    setStatus: (id, status) => {
      const row = rows.find((item) => item.id === id);
      if (row === undefined) return false;
      row.status = status;
      return true;
    },
    interruptRunning: () => [],
    settleRunning: () => 0,
    pruneSettled: () => 0,
  };
  const broadcast: ServerEvent[] = [];
  const queueOf = <T,>(map: Map<string, T[]>, botId: string): T[] => {
    const list = map.get(botId) ?? [];
    map.set(botId, list);
    return list;
  };
  const deps: ChatDependencies = {
    pool,
    dataDir: "/tmp/pibot-chat-deliver-rebuild",
    readHistory: () => ({ messages: [], tools: [], hasMore: false }),
    inbox,
    botConfig: (botId) => (botId === BOT ? CONFIG : undefined),
    listBotConfigs: () => [CONFIG],
    modeFor: () => options.mode,
    listModels: () => [],
    defaultModel: "fake/echo",
    decideInbound,
    broadcast: (event) => broadcast.push(event),
    broadcastError: () => undefined,
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => 1_000,
    resetConversation: async () => undefined,
    pendingInbound: new Map<string, PendingInbound[]>(),
    pendingSteers: new Map<string, PendingSteer[]>(),
    queueOf,
    takeFirst: <T,>(map: Map<string, T[]>, botId: string, match: (item: T) => boolean): T | undefined => {
      const list = queueOf(map, botId);
      const index = list.findIndex(match);
      return index === -1 ? undefined : list.splice(index, 1)[0];
    },
  };
  const deliver = createChatDeliver(deps, createChatMedia(deps), () => undefined);
  return { deliver, pool, sessions, rows };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("a queued message when its session is rebuilt", () => {
  it("is handed to the new session once instead of waiting for a restart", async () => {
    const { deliver, pool, sessions, rows } = setup({ mode: "queue", nextSessionDelivers: true });
    await deliver.deliverUserMessage({ botId: BOT, text: "第二条", clientId: "c-2" });
    await settle();
    expect(sessions[0]?.followUps).toEqual(["第二条"]);

    await pool.dispose(BOT);
    await settle();

    expect(sessions[1]?.followUps).toEqual(["第二条"]);
    // The first row is closed so a restart does not replay it next to the resent one.
    expect(rows.map((row) => row.status)).toEqual(["failed", "queued"]);
    expect(rows.map((row) => row.clientId)).toEqual(["c-2", "c-2"]);
  });

  it("says so when the resent message is lost again", async () => {
    const { deliver, pool, sessions } = setup({ mode: "steer", nextSessionDelivers: false });
    await deliver.deliverUserMessage({ botId: BOT, text: "第二条" });
    await settle();
    await pool.dispose(BOT);
    await settle();
    expect(sessions[1]?.followUps).toEqual(["第二条"]);

    await pool.dispose(BOT);
    await settle();

    expect(sessions[2]?.notices).toEqual([LOST_TO_REBUILD_NOTICE]);
    expect(sessions[2]?.followUps).toEqual([]);
  });

  it("leaves a message the old session already handed over alone", async () => {
    const { deliver, pool, sessions, rows } = setup({ mode: "queue", nextSessionDelivers: true });
    const first = sessions[0];
    if (first === undefined) throw new Error("no session");
    first.delivers = true;
    await deliver.deliverUserMessage({ botId: BOT, text: "第一条" });
    await settle();
    await pool.dispose(BOT);
    await settle();

    expect(sessions).toHaveLength(1);
    expect(rows.map((row) => row.status)).toEqual(["queued"]);
  });

  it("hands a message pi had queued behind a failed turn to the rebuilt session", async () => {
    const { deliver, sessions, rows } = setup({ mode: "steer", nextSessionDelivers: true });
    const first = sessions[0];
    if (first === undefined) throw new Error("no session");
    let release = (): void => undefined;
    first.promptGate = new Promise<void>((resolve) => { release = resolve; });
    first.failPrompt = new Error("stream broke");
    (first as { isRunning: boolean }).isRunning = false;
    await deliver.deliverUserMessage({ botId: BOT, text: "第一条" });
    (first as { isRunning: boolean }).isRunning = true;
    first.delivers = true;
    await deliver.deliverUserMessage({ botId: BOT, text: "第二条", clientId: "c-2" });
    await settle();
    expect(first.followUps).toEqual(["第二条"]);

    release();
    await settle();

    expect(sessions[1]?.followUps).toEqual(["第二条"]);
    expect(rows.map((row) => row.status)).toEqual(["failed", "failed", "queued"]);
  });

  it("still hands a message pi had queued to the rebuilt session when the owner stopped the turn", async () => {
    const { deliver, sessions, rows } = setup({ mode: "steer", nextSessionDelivers: true });
    const first = sessions[0];
    if (first === undefined) throw new Error("no session");
    let release = (): void => undefined;
    first.promptGate = new Promise<void>((resolve) => { release = resolve; });
    first.failPrompt = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    (first as { isRunning: boolean }).isRunning = false;
    await deliver.deliverUserMessage({ botId: BOT, text: "第一条" });
    (first as { isRunning: boolean }).isRunning = true;
    first.delivers = true;
    await deliver.deliverUserMessage({ botId: BOT, text: "第二条", clientId: "c-2" });
    await settle();

    release();
    await settle();

    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.followUps).toEqual(["第二条"]);
    expect(rows.map((row) => row.status)).toEqual(["failed", "failed", "queued"]);
    expect(rows.at(-1)?.clientId).toBe("c-2");
  });

  it("hands a message the stop caught mid-merge to the rebuilt session, after one rebuild", async () => {
    const { deliver, sessions, rows } = setup({ mode: "steer", nextSessionDelivers: true });
    const first = sessions[0];
    if (first === undefined) throw new Error("no session");
    let release = (): void => undefined;
    const stop = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    first.promptGate = new Promise<void>((resolve) => { release = resolve; });
    first.failPrompt = stop;
    (first as { isRunning: boolean }).isRunning = false;
    await deliver.deliverUserMessage({ botId: BOT, text: "第一条" });
    (first as { isRunning: boolean }).isRunning = true;
    first.failSteer = stop;
    await deliver.deliverUserMessage({ botId: BOT, text: "不对，换成第二种", clientId: "c-2" });
    await settle();
    // Nothing rebuilt yet: the stopped turn's own rebuild is the one that takes it.
    expect(sessions).toHaveLength(1);
    expect(rows[1]?.status).toBe("queued");

    release();
    await settle();

    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.followUps).toEqual(["不对，换成第二种"]);
    expect(rows.map((row) => row.status)).toEqual(["failed", "failed", "queued"]);
  });

  it("transfers pending job results to the rebuilt session after a turn error", async () => {
    const { deliver, sessions } = setup({ mode: "queue", nextSessionDelivers: true });
    const first = sessions[0];
    if (first === undefined) throw new Error("no session");
    let resolved = false;
    first.failPrompt = new Error("stream broke");
    first.pendingJobBatch = {
      texts: ["[后台任务] 任务A完成"],
      jobResultIds: ["j-a"],
      resolve: () => { resolved = true; },
      reject: () => { throw new Error("should not reject transferred batch"); },
    };
    // Mark idle so deliverUserMessage starts a prompt (which will reject and rebuild).
    (first as { isRunning: boolean }).isRunning = false;
    await deliver.deliverUserMessage({ botId: BOT, text: "触发报错" });
    await settle();

    expect(sessions).toHaveLength(2);
    expect(resolved).toBe(true);
    expect(sessions[1]?.deliveredJobBatches.map((batch) => batch.jobResultIds)).toEqual([["j-a"]]);
  });
});
