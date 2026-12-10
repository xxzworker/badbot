import type { ChatMessage, PushPayload, ServerEvent } from "@pibot/protocol";
import { describe, expect, it } from "vitest";
import { createBroadcaster } from "./broadcast.js";
import type { PushServiceLike } from "./push.js";

const BOT = "main";

function assistant(id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, botId: BOT, role: "assistant", text, createdAt: 1, ...extra };
}

/** No web client connected: every push-eligible event goes to the phone. */
function harness(pushes: PushPayload[]) {
  const pushService: PushServiceLike = {
    config: () => ({ publicKey: "k" }),
    list: () => [],
    upsert: () => undefined,
    remove: () => false,
    removeById: () => false,
    sendTest: async () => undefined,
    notifyProactive: async (payload) => {
      pushes.push(payload);
    },
  };
  const broadcaster = createBroadcaster({
    log: { error: () => undefined, warn: () => undefined },
    botConfig: (botId) => (botId === BOT ? { name: "管家" } : undefined),
    pushService,
    wsTransport: () => ({
      accept: () => undefined,
      send: () => undefined,
      broadcast: () => undefined,
      closeUnauthorized: () => undefined,
      clientCount: () => 0,
      slowConsumerDrops: () => 0,
      close: () => undefined,
    }),
    rememberWakeups: () => undefined,
    telegram: () => undefined,
    feishu: () => undefined,
  });
  return (event: ServerEvent): void => {
    broadcaster.broadcast(event);
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("web push: which conversation a notification belongs to", () => {
  it("does not push a card the group is waiting on", async () => {
    const pushes: PushPayload[] = [];
    const broadcast = harness(pushes);
    broadcast({
      type: "approval.request",
      approvalId: "a1",
      botId: BOT,
      command: "rm -rf build",
      reason: "危险命令",
      roomId: "team",
    });
    broadcast({ type: "ask.request", askId: "k1", botId: BOT, question: "用哪个？", options: ["甲", "乙"], roomId: "team" });
    broadcast({ type: "secret.request", secretId: "s1", botId: BOT, keyName: "KEY", roomId: "team" });
    await settle();
    expect(pushes).toEqual([]);
  });

  it("still pushes the same cards when they belong to the 1:1 chat", async () => {
    const pushes: PushPayload[] = [];
    const broadcast = harness(pushes);
    broadcast({ type: "approval.request", approvalId: "a1", botId: BOT, command: "rm -rf build", reason: "危险命令" });
    broadcast({ type: "ask.request", askId: "k1", botId: BOT, question: "用哪个？", options: ["甲", "乙"] });
    await settle();
    expect(pushes.map((payload) => payload.tag)).toEqual(["approval-a1", "ask-k1"]);
  });

  it("does not push a group bubble, but pushes one the bot says to the owner privately", async () => {
    const pushes: PushPayload[] = [];
    const broadcast = harness(pushes);
    broadcast({ type: "message.end", botId: BOT, roomId: "team", messageId: "m1", message: assistant("m1", "群里说") });
    await settle();
    expect(pushes).toEqual([]);

    // message_user inside a group turn: the bubble is the bot's own line to the owner.
    broadcast({ type: "message.end", botId: BOT, messageId: "say:c1", message: assistant("say:c1", "顺手汇报一句") });
    await settle();
    expect(pushes.map((payload) => payload.body)).toEqual(["顺手汇报一句"]);
  });
});
