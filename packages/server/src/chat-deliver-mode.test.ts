import type { ChatMessage, ModelOption, ServerEvent } from "@pibot/protocol";
import { decideInbound, enterRoomTurn, InboxRepo, migrate, openDb, SettingsRepo } from "@pibot/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BotRuntimeLike, InboxRepoLike, SessionPoolLike } from "./contracts.js";
import type { BusyInputMode } from "./contracts.js";
import type { BotConfig } from "./config.js";
import type { ChatDependencies, PendingInbound, PendingSteer } from "./chat.js";
import { createChatDeliver } from "./chat-deliver.js";
import { createChatMedia } from "./chat-media.js";
import { createChannelRuntime } from "./channel-runtime.js";
import { FileSecretsStore } from "./secrets.js";
import type { AppStoreLike } from "./contracts.js";
import type { ChatHandlers } from "./chat.js";
import type { HttpDeps } from "./routes.js";
import type { FeishuEventHandlers } from "./channels/feishu.js";

const BOT = "main";
const CONFIG: BotConfig = { id: BOT, name: "管家" };
const MODELS: ModelOption[] = [
  { id: "fake/echo", name: "离线演示模型", provider: "fake", providerName: "fake", supportsImages: true },
];

/** Records the delivery calls in order, so a test can tell steer from followUp from abort+prompt. */
class FakeSession {
  readonly botId = BOT;
  isRunning = true;
  compacting = false;
  readonly calls: string[] = [];
  readonly texts: string[] = [];

  private record(call: string, text: string): void {
    this.calls.push(call);
    this.texts.push(text);
  }

  async prompt(text: string): Promise<void> {
    this.record("prompt", text);
  }

  async steer(text: string): Promise<void> {
    this.record("steer", text);
  }

  async followUp(text: string): Promise<void> {
    this.record("followUp", text);
  }

  async abort(): Promise<void> {
    this.calls.push("abort");
  }

  subscribe(): () => void {
    return () => undefined;
  }

  async dispose(): Promise<void> {
    return undefined;
  }
}

interface Busy {
  running: boolean;
  activeJobs: number;
  compacting: boolean;
}

function makeDeps(options: {
  mode: BusyInputMode;
  busy: Busy;
  session: FakeSession;
  /** Records every card skip as "<card>:<botId>:<scope>". */
  skips?: string[];
  inbox?: InboxRepoLike;
  inboxWriteError?: boolean;
}) {
  const broadcast: ServerEvent[] = [];
  const inboxRows: Array<{ id: string; text: string; status: string }> = [];
  const session = options.session;
  const runtime: BotRuntimeLike = {
    botId: BOT,
    session,
    busyState: () => options.busy,
  };
  const pool: SessionPoolLike = {
    get: (botId) => (botId === BOT ? runtime : undefined),
    getOrCreate: async () => runtime,
    subscribe: () => () => undefined,
    dispose: async () => undefined,
    disposeAll: async () => undefined,
  };
  const inbox: InboxRepoLike = {
    create: (input) => {
      if (options.inboxWriteError === true) throw new Error("disk full");
      inboxRows.push({ id: input.id, text: input.text, status: input.status ?? "queued" });
      return {
        id: input.id,
        botId: input.botId,
        kind: "user",
        text: input.text,
        attachments: input.attachments ?? null,
        clientId: input.clientId ?? null,
        origin: input.origin ?? null,
        status: input.status ?? "queued",
        createdAt: input.createdAt ?? 1,
        updatedAt: input.createdAt ?? 1,
      };
    },
    listQueued: () => [],
    botsWithStatus: () => [],
    setStatus: (id, status) => {
      const row = inboxRows.find((item) => item.id === id);
      if (row === undefined) return false;
      row.status = status;
      return true;
    },
    interruptRunning: () => [],
    settleRunning: () => 0,
    pruneSettled: () => 0,
  };
  const pendingInbound = new Map<string, PendingInbound[]>();
  const pendingSteers = new Map<string, PendingSteer[]>();
  const queueOf = <T,>(map: Map<string, T[]>, botId: string): T[] => {
    const list = map.get(botId) ?? [];
    map.set(botId, list);
    return list;
  };
  const deps: ChatDependencies = {
    pool,
    dataDir: "/tmp/pibot-chat-deliver-mode",
    readHistory: () => ({ messages: [], tools: [], hasMore: false }),
    inbox: options.inbox ?? inbox,
    botConfig: (botId) => (botId === BOT ? CONFIG : undefined),
    listBotConfigs: () => [CONFIG],
    modeFor: () => options.mode,
    listModels: () => MODELS,
    defaultModel: "fake/echo",
    decideInbound,
    ...(options.skips === undefined
      ? {}
      : {
          approvalGate: {
            ensure: async () => undefined,
            resolve: () => false,
            recoverAfterRestart: () => 0,
            skipPending: (botId: string, scope?: "all" | "private") => {
              options.skips?.push(`approval:${botId}:${scope ?? "all"}`);
              return 0;
            },
          },
          askUserGate: {
            open: () => undefined,
            resolve: () => false,
            skipPending: (botId: string, scope?: "all" | "private") => {
              options.skips?.push(`ask:${botId}:${scope ?? "all"}`);
              return 0;
            },
          },
          secretGate: {
            open: () => undefined,
            resolve: () => false,
            skipPending: (botId: string, scope?: "all" | "private") => {
              options.skips?.push(`secret:${botId}:${scope ?? "all"}`);
              return 0;
            },
          },
        }),
    broadcast: (event) => broadcast.push(event),
    broadcastError: () => undefined,
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => 1_000,
    resetConversation: async () => undefined,
    pendingInbound,
    pendingSteers,
    queueOf,
    takeFirst: <T,>(map: Map<string, T[]>, botId: string, match: (item: T) => boolean): T | undefined => {
      const list = queueOf(map, botId);
      const index = list.findIndex(match);
      return index === -1 ? undefined : list.splice(index, 1)[0];
    },
  };
  const deliver = createChatDeliver(deps, createChatMedia(deps), () => undefined);
  return { deliver, broadcast, inboxRows, pendingInbound, pendingSteers };
}

/** The delivery work is fire-and-forget; let its first awaits finish. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("busy-mode delivery wiring", () => {
  it("does not run a channel instruction when its durable inbox write fails", async () => {
    const session = new FakeSession();
    const { deliver } = makeDeps({ mode: "queue", busy: { running: false, activeJobs: 0, compacting: false }, session,
      inbox: { claimChannelMessage: () => { throw new Error("disk full"); } } as unknown as InboxRepoLike,
    });
    expect((await deliver.deliverUserMessage({ botId: BOT, text: "do work", channelMessageId: "event" })).ok).toBe(false);
    expect(session.calls).toEqual([]);
  });
  it("atomically deduplicates channel instructions across concurrent delivery, restart and inbox pruning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-channel-inbox-"));
    const path = join(dir, "pibot.db");
    let db = openDb(path);
    try {
      migrate(db);
      const session = new FakeSession();
      const secrets = new FileSecretsStore(join(dir, "secrets.json"), {});
      const channelsFor = (deliver: ReturnType<typeof createChatDeliver>) => createChannelRuntime({
        store: { settings: new SettingsRepo(db) } as unknown as AppStoreLike, secrets,
        fetchFn: async () => { throw new Error("unexpected network request"); },
        dataDir: dir, now: Date.now, chatHandlers: deliver as unknown as ChatHandlers,
        httpDeps: {} as HttpDeps, resetConversation: async () => undefined,
        connectEvents: (_creds: { appId: string; appSecret: string }, handlers: FeishuEventHandlers) => {
          handlers.onState("connected");
          return { close: async (): Promise<void> => undefined };
        },
      });
      const event = (eventId: string, messageId = "message-one") => ({
        event_id: eventId,
        message: { message_id: messageId, chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "只执行一次" }) },
      });
      const first = new InboxRepo(db);
      const { deliver } = makeDeps({ mode: "queue", busy: { running: false, activeJobs: 0, compacting: false }, session, inbox: first });
      const channels = await channelsFor(deliver);
      // A paired channel as stored: connecting would ask Feishu for a token over the network.
      new SettingsRepo(db).set("feishu", { enabled: true, appId: "cli_1", botId: BOT, owner: { id: "oc_1", label: null } });
      secrets.setFeishu({ appSecret: "s" });
      await Promise.all([channels.feishu.handleMessage(event("event-one")), channels.feishu.handleMessage(event("event-two"))]);
      expect(session.calls).toEqual(["prompt"]);
      expect(first.listByBot(BOT)).toHaveLength(1);
      const row = first.listByBot(BOT)[0];
      if (row === undefined) throw new Error("missing durable inbound");
      first.setStatus(row.id, "done");
      first.pruneSettled(Date.now() + 1000);
      expect(first.listByBot(BOT)).toHaveLength(0);
      db.close();
      db = openDb(path);
      const restarted = makeDeps({ mode: "queue", busy: { running: false, activeJobs: 0, compacting: false }, session, inbox: new InboxRepo(db) });
      const restartedChannels = await channelsFor(restarted.deliver);
      await restartedChannels.feishu.handleMessage(event("event-three"));
      expect(session.calls).toEqual(["prompt"]);
      await restartedChannels.feishu.handleMessage(event("event-four", "message-two"));
      expect(session.calls).toEqual(["prompt", "prompt"]);
    } finally {
      if (db.isOpen) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not accept or run an owner message when its inbox write fails", async () => {
    const session = new FakeSession();
    const { deliver, broadcast } = makeDeps({
      mode: "queue", busy: { running: false, activeJobs: 0, compacting: false }, session,
      inboxWriteError: true,
    });
    await expect(deliver.deliverUserMessage({ botId: BOT, text: "不能丢的消息" })).rejects.toThrow("消息未能保存");
    expect(session.calls).toEqual([]);
    expect(broadcast).toEqual([]);
  });

  it("steers in steer mode and shows the bubble as queued", async () => {
    const session = new FakeSession();
    const { deliver, broadcast, inboxRows, pendingSteers } = makeDeps({
      mode: "steer",
      busy: { running: true, activeJobs: 0, compacting: false },
      session,
    });

    const result = await deliver.deliverUserMessage({ botId: BOT, text: "改用 JWT" });
    await settle();

    expect(result).toEqual({ ok: true, result: { type: "ack" } });
    expect(session.calls).toEqual(["steer"]);
    // The session-runtime adds the steer prefix; the server hands it the owner's words.
    expect(session.texts).toEqual(["改用 JWT"]);
    expect(inboxRows).toEqual([{ id: expect.any(String), text: "改用 JWT", status: "queued" }]);
    expect(pendingSteers.get(BOT)?.map((item) => item.text)).toEqual(["改用 JWT"]);
    const bubbles = broadcast.flatMap((event) =>
      event.type === "message.start" && event.message.role === "user" ? [event.message] : [],
    );
    expect(bubbles.map((message: ChatMessage) => message.delivery)).toEqual(["queued"]);
  });

  it("queues in queue mode: a follow-up, never a mid-turn steer", async () => {
    const session = new FakeSession();
    const { deliver, pendingSteers } = makeDeps({
      mode: "queue",
      busy: { running: true, activeJobs: 0, compacting: false },
      session,
    });

    await deliver.deliverUserMessage({ botId: BOT, text: "改用 JWT" });
    await settle();

    expect(session.calls).toEqual(["followUp"]);
    expect(session.texts).toEqual(["改用 JWT"]);
    expect(pendingSteers.get(BOT)?.map((item) => item.text)).toEqual(["改用 JWT"]);
  });

  it("aborts before prompting in interrupt mode", async () => {
    const session = new FakeSession();
    const { deliver, inboxRows } = makeDeps({
      mode: "interrupt",
      busy: { running: true, activeJobs: 0, compacting: false },
      session,
    });

    await deliver.deliverUserMessage({ botId: BOT, text: "改用 JWT" });
    await settle();

    expect(session.calls).toEqual(["abort", "prompt"]);
    expect(session.texts).toEqual(["改用 JWT"]);
    // The abort's own idle must not close the new row, so it is written as sending.
    expect(inboxRows.map((row) => row.status)).toEqual(["sending"]);
  });

  it("demotes interrupt to a follow-up while a background job owns the turn", async () => {
    const session = new FakeSession();
    const { deliver } = makeDeps({
      mode: "interrupt",
      busy: { running: true, activeJobs: 1, compacting: false },
      session,
    });

    await deliver.deliverUserMessage({ botId: BOT, text: "改用 JWT" });
    await settle();

    expect(session.calls).toEqual(["followUp"]);
  });

  it("queues behind a group turn in interrupt mode instead of aborting it", async () => {
    const session = new FakeSession();
    const { deliver } = makeDeps({
      mode: "interrupt",
      busy: { running: true, activeJobs: 0, compacting: false },
      session,
    });
    const leave = enterRoomTurn(BOT, "team");
    try {
      await deliver.deliverUserMessage({ botId: BOT, text: "改用 JWT" });
      await settle();
    } finally {
      leave();
    }
    // The shared session belongs to the group until that turn ends: the owner's line waits.
    expect(session.calls).toEqual(["followUp"]);
    expect(session.texts).toEqual(["改用 JWT"]);
  });

  it("settles only the private cards when the owner writes in the 1:1 chat", async () => {
    const session = new FakeSession();
    const skips: string[] = [];
    const { deliver } = makeDeps({
      mode: "queue",
      busy: { running: true, activeJobs: 0, compacting: false },
      session,
      skips,
    });
    await deliver.deliverUserMessage({ botId: BOT, text: "改用 JWT" });
    await settle();
    // A card the group is waiting on keeps waiting; only its own chat's cards are dropped, and a
    // secret card outlives the message.
    expect(skips).toEqual(["approval:main:private", "ask:main:private"]);
  });

  it("voids an open question even when the bot is idle: the message is the owner's reply", async () => {
    const session = new FakeSession();
    session.isRunning = false;
    const skips: string[] = [];
    const { deliver } = makeDeps({
      mode: "queue",
      busy: { running: false, activeJobs: 0, compacting: false },
      session,
      skips,
    });
    await deliver.deliverUserMessage({ botId: BOT, text: "换个话题" });
    await settle();
    expect(skips).toEqual(["approval:main:private", "ask:main:private"]);
    expect(session.calls).toEqual(["prompt"]);
  });

  it("prompts an idle bot no matter which mode is set", async () => {
    for (const mode of ["steer", "queue", "interrupt"] as const) {
      const session = new FakeSession();
      session.isRunning = false;
      const { deliver } = makeDeps({
        mode,
        busy: { running: false, activeJobs: 0, compacting: false },
        session,
      });
      await deliver.deliverUserMessage({ botId: BOT, text: "你好" });
      await settle();
      expect(session.calls, mode).toEqual(["prompt"]);
    }
  });

});
