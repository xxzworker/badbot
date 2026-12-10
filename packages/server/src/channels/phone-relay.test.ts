import { describe, expect, it } from "vitest";
import type { Attachment, ServerEvent } from "@pibot/protocol";
import { PhoneRelay, type PhoneHost } from "./phone-relay.js";

function createFakeHost(overrides: Partial<PhoneHost> = {}) {
  const replies: Array<{ chatIds: string[]; text: string; attachments: Attachment[] | undefined }> = [];
  const approvals: Array<{ chatIds: string[]; event: Extract<ServerEvent, { type: "approval.request" }> }> = [];
  const asks: Array<{ chatIds: string[]; event: Extract<ServerEvent, { type: "ask.request" }> }> = [];
  const errors: Array<string | undefined> = [];
  const warnings: Array<Record<string, unknown>> = [];
  let bindingCalls = 0;
  let targetCalls = 0;
  let state = { enabled: true, botId: "main" as string | null, targets: ["chat-1"] };

  const host: PhoneHost = {
    binding: () => {
      bindingCalls += 1;
      return { enabled: state.enabled, botId: state.botId };
    },
    targets: () => {
      targetCalls += 1;
      return state.targets;
    },
    sendReply: async (chatIds, text, attachments) => {
      replies.push({ chatIds, text, attachments });
    },
    sendApproval: async (chatIds, event) => {
      approvals.push({ chatIds, event });
    },
    sendAsk: async (chatIds, event) => {
      asks.push({ chatIds, event });
    },
    outboundError: () => errors[errors.length - 1],
    setOutboundError: (message) => {
      errors.push(message);
    },
    log: {
      warn: (fields) => {
        warnings.push(fields);
      },
    },
    ...overrides,
  };

  return {
    host,
    relay: new PhoneRelay(host),
    replies,
    approvals,
    asks,
    errors,
    warnings,
    counts: () => ({ bindingCalls, targetCalls }),
    setState: (next: Partial<typeof state>) => {
      state = { ...state, ...next };
    },
  };
}

function assistantMessage(text: string, overrides: Partial<Extract<ServerEvent, { type: "message.end" }>["message"]> = {}): ServerEvent {
  return {
    type: "message.end",
    botId: overrides.botId ?? "main",
    messageId: overrides.id ?? "m1",
    message: {
      id: "m1",
      botId: "main",
      role: "assistant",
      text,
      createdAt: 1,
      ...overrides,
    },
  };
}

describe("PhoneRelay", () => {
  it("forwards assistant replies only while a phone turn is active, and clears on private turn.state idle", async () => {
    const { relay, replies } = createFakeHost();

    relay.handleServerEvent(assistantMessage("web reply"));
    await relay.flush();
    expect(replies).toEqual([]);

    relay.markInbound("main");
    relay.handleServerEvent(assistantMessage("phone reply"));
    await relay.flush();
    expect(replies).toEqual([{ chatIds: ["chat-1"], text: "phone reply", attachments: undefined }]);

    relay.handleServerEvent({ type: "turn.state", botId: "main", state: "idle", roomId: "team" });
    relay.handleServerEvent(assistantMessage("still phone turn"));
    await relay.flush();
    expect(replies).toHaveLength(2);

    relay.handleServerEvent({ type: "turn.state", botId: "main", state: "idle" });
    relay.handleServerEvent(assistantMessage("after idle"));
    await relay.flush();
    expect(replies).toHaveLength(2);
  });

  it("always forwards proactive wakeup and job replies", async () => {
    const { relay, replies } = createFakeHost();

    relay.handleServerEvent(assistantMessage("wake up", { origin: "wakeup" }));
    relay.handleServerEvent(assistantMessage("job done", { origin: "job" }));
    await relay.flush();

    expect(replies.map((entry) => entry.text)).toEqual(["wake up", "job done"]);
  });

  it("drops group message.end but forwards group approval.request and ask.request", async () => {
    const { relay, replies, approvals, asks } = createFakeHost();
    relay.markInbound("main");

    relay.handleServerEvent(assistantMessage("group chat", { roomId: "room-1", origin: "wakeup" }));
    relay.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-room",
      botId: "main",
      command: "ls -la",
      reason: "check",
      roomId: "room-1",
    });
    relay.handleServerEvent({
      type: "ask.request",
      askId: "ask-room",
      botId: "main",
      question: "继续吗？",
      options: ["是", "否"],
      roomId: "room-1",
    });
    await relay.flush();

    expect(replies).toEqual([]);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.event.approvalId).toBe("ap-room");
    expect(asks).toHaveLength(1);
    expect(asks[0]?.event.askId).toBe("ask-room");
  });

  it("ignores cards and replies for other bots or when binding is disabled", async () => {
    const { relay, replies, approvals, asks, setState } = createFakeHost();
    relay.markInbound("other");
    relay.markInbound("main");

    relay.handleServerEvent(assistantMessage("other bot", { botId: "other", origin: "wakeup" }));
    relay.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-other",
      botId: "other",
      command: "pwd",
      reason: "other",
    });
    relay.handleServerEvent({
      type: "ask.request",
      askId: "ask-other",
      botId: "other",
      question: "?",
      options: [],
    });

    setState({ enabled: false });
    relay.handleServerEvent(assistantMessage("disabled", { origin: "wakeup" }));
    relay.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-disabled",
      botId: "main",
      command: "pwd",
      reason: "disabled",
    });
    await relay.flush();

    expect(replies).toEqual([]);
    expect(approvals).toEqual([]);
    expect(asks).toEqual([]);
  });

  it("returns synchronously on message.delta without reading binding or targets", async () => {
    const { relay, counts } = createFakeHost();

    relay.handleServerEvent({
      type: "message.delta",
      botId: "main",
      messageId: "m1",
      textDelta: "tok",
    });
    await relay.flush();

    expect(counts()).toEqual({ bindingCalls: 0, targetCalls: 0 });
  });

  it("sets outbound error on failure and clears it on the next successful send", async () => {
    let fail = true;
    const { relay, errors, warnings } = createFakeHost({
      sendReply: async () => {
        if (fail) throw new Error("network down");
      },
    });

    relay.handleServerEvent(assistantMessage("first", { origin: "wakeup" }));
    await relay.flush();
    expect(errors).toEqual(["network down"]);
    expect(warnings).toEqual([{ event: "message.end", err: "network down" }]);

    // Skipped events must not clear the sticky error.
    relay.handleServerEvent(assistantMessage("skipped web reply"));
    await relay.flush();
    expect(errors).toEqual(["network down"]);

    fail = false;
    relay.handleServerEvent(assistantMessage("second", { origin: "wakeup" }));
    await relay.flush();
    expect(errors).toEqual(["network down", undefined]);
  });

  it("clears an error the host already shows when the next send succeeds", async () => {
    const { relay, errors } = createFakeHost({ outboundError: () => "left by an earlier process" });

    relay.handleServerEvent(assistantMessage("after restart", { origin: "wakeup" }));
    await relay.flush();
    expect(errors).toEqual([undefined]);
  });
});
