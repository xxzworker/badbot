import type { PendingJobBatch } from "@pibot/core";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatHandlers } from "./chat.js";
import type { BotRuntimeLike, SessionPoolLike } from "./contracts.js";
import { subscribeSessionEvents } from "./event-subscription.js";
import { createInboundTracker } from "./inbound.js";

afterEach(() => vi.restoreAllMocks());

it("logs a deferred session rebuild failure without an unhandled rejection", async () => {
  let onEvent: (botId: string, event: ServerEvent) => void = () => undefined;
  const failure = new Error("session creation failed");
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const pool: SessionPoolLike = {
    get: () => undefined,
    getOrCreate: async () => { throw failure; },
    dispose: async () => undefined,
    disposeAll: async () => undefined,
    subscribe: (listener) => {
      onEvent = listener;
      return () => undefined;
    },
  };
  const inbound = createInboundTracker();
  const pendingRestart = new Set(["main"]);
  const off = subscribeSessionEvents({
    pool,
    inbound,
    chatHandlers: {} as ChatHandlers,
    pendingInbound: inbound.pendingInbound,
    pendingRestart,
    broadcast: () => undefined,
  });
  try {
    onEvent("main", { type: "turn.state", botId: "main", state: "idle" });
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("session restart failed", "main", failure));
    expect(pendingRestart.size).toBe(0);
  } finally {
    off();
  }
});

it("hands pending job results from the old session to the replacement on pendingRestart", async () => {
  let onEvent: (botId: string, event: ServerEvent) => void = () => undefined;
  let disposed = false;
  let resolved = false;
  let pending: PendingJobBatch | undefined = {
    texts: ["[后台任务] 任务一完成", "[后台任务] 任务二完成"],
    jobResultIds: ["j1", "j2"],
    resolve: () => { resolved = true; },
    reject: () => { throw new Error("should not reject transferred batch"); },
  };
  const delivered: PendingJobBatch[] = [];
  const oldBot: BotRuntimeLike = {
    botId: "main",
    busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
    session: {
      botId: "main",
      isRunning: false,
      prompt: async () => undefined,
      steer: async () => undefined,
      followUp: async () => undefined,
      abort: async () => undefined,
      subscribe: () => () => undefined,
      takePendingJobBatch: () => {
        const batch = pending;
        pending = undefined;
        return batch;
      },
      dispose: async () => {
        disposed = true;
        if (pending !== undefined) pending.reject(new Error("会话已关闭"));
      },
    },
  };
  const freshBot: BotRuntimeLike = {
    botId: "main",
    busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
    session: {
      botId: "main",
      isRunning: false,
      prompt: async () => undefined,
      steer: async () => undefined,
      followUp: async () => undefined,
      abort: async () => undefined,
      subscribe: () => () => undefined,
      deliverJobBatch: async (batch) => {
        delivered.push(batch);
        batch.resolve();
      },
      dispose: async () => undefined,
    },
  };
  let current: BotRuntimeLike | undefined = oldBot;
  const pool: SessionPoolLike = {
    get: () => current,
    getOrCreate: async () => {
      current ??= freshBot;
      return current;
    },
    dispose: async () => {
      const old = current;
      current = undefined;
      await old?.session.dispose();
    },
    disposeAll: async () => undefined,
    subscribe: (listener) => {
      onEvent = listener;
      return () => undefined;
    },
  };
  const inbound = createInboundTracker();
  const pendingRestart = new Set(["main"]);
  const off = subscribeSessionEvents({
    pool,
    inbound,
    chatHandlers: {} as ChatHandlers,
    pendingInbound: inbound.pendingInbound,
    pendingRestart,
    broadcast: () => undefined,
  });
  try {
    onEvent("main", { type: "turn.state", botId: "main", state: "idle" });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(disposed).toBe(true);
    expect(resolved).toBe(true);
    expect(delivered[0]?.jobResultIds).toEqual(["j1", "j2"]);
  } finally {
    off();
  }
});
