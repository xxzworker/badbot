import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerEvent } from "@pibot/protocol";
import type { SettingsRepoLike } from "../contracts.js";
import { FileSecretsStore } from "../secrets.js";
import {
  createFeishuChannel,
  FEISHU_OPEN_API,
  FEISHU_PAIRED_TEXT,
  FEISHU_PAIRING_WRONG_TEXT,
  FEISHU_SETTINGS_KEY,
  FEISHU_UNREADABLE_TEXT,
  FEISHU_UPLOAD_DENIED_TEXT,
  type FeishuInbound,
  type InboundResult,
  type FeishuEventHandlers,
} from "./feishu.js";

class MemorySettings implements SettingsRepoLike {
  readonly rows = new Map<string, unknown>();
  get(key: string): unknown {
    return this.rows.get(key);
  }
  set(key: string, value: unknown): void {
    this.rows.set(key, value);
  }
}

/** Per harness: make `owner` the paired chat and forget the setup calls. */
const owners = new Map<object, (owner: string) => void>();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Fixtures are written as Feishu's full v2 envelope; the long connection hands over the event plus its id. */
function deliver(channel: { handleMessage(event: unknown): Promise<void> }, body: unknown): Promise<void> {
  const envelope = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const header = typeof envelope["header"] === "object" && envelope["header"] !== null ? (envelope["header"] as Record<string, unknown>) : {};
  const event = typeof envelope["event"] === "object" && envelope["event"] !== null ? (envelope["event"] as Record<string, unknown>) : envelope;
  return channel.handleMessage({ ...event, ...(typeof header["event_id"] === "string" ? { event_id: header["event_id"] } : {}) });
}

describe("FeishuChannel", () => {
  it("uses the message ID across redelivered events and falls back to the event ID", async () => {
    const { channel, inbound } = harness();
    await enable(channel);
    const body = (eventId: string, messageId?: string) => ({
      header: { event_type: "im.message.receive_v1", event_id: eventId },
      event: { message: { chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "只做一次" }), ...(messageId === undefined ? {} : { message_id: messageId }) } },
    });
    await deliver(channel, body("event-one", "message-one"));
    await deliver(channel, body("event-two", "message-one"));
    await deliver(channel, body("event-three"));
    expect(inbound[0]?.channelMessageId).toBeDefined();
    expect(inbound[1]?.channelMessageId).toBe(inbound[0]?.channelMessageId);
    expect(inbound[2]?.channelMessageId).toBeDefined();
    expect(inbound[2]?.channelMessageId).not.toBe(inbound[0]?.channelMessageId);
  });

  it("starts and stops the injected connection and records the last event time", async () => {
    const harnessValue = harness();
    const { channel, eventHandlers, closes } = harnessValue;
    expect(channel.view()).toMatchObject({ status: "off", lastEventAt: null });
    await channel.update({ appId: "cli_1", appSecret: "s", botId: "main" });
    expect(channel.view()).toMatchObject({ status: "connected", lastEventAt: null });
    await eventHandlers()?.onMessage({
      event_id: "event-one",
      message: {
        message_id: "message-one",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "你好" }),
      },
    });
    expect(channel.view().lastEventAt).toBe(1);
    await channel.update({ enabled: false });
    expect(closes()).toBe(1);
    expect(channel.view()).toMatchObject({ status: "off", lastEventAt: null });
    await channel.update({ appId: "" });
    expect(closes()).toBe(1);
  });
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function harness(messageReply?: { body: unknown; status: number }) {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-feishu-"));
    dirs.push(dataDir);
    const settings = new MemorySettings();
    const secrets = new FileSecretsStore(join(dataDir, "secrets.json"), {});
    const inbound: FeishuInbound[] = [];
    const calls: Array<{ url: string; body: unknown; authorization?: string; contentType?: string }> = [];
    /** Canned outcomes for Open API calls (uploads and messages), used up before the default reply. */
    const scripted: Array<() => Response | Promise<Response>> = [];
    const sleeps: number[] = [];
    const state: { inboundResult: InboundResult; tokens: number } = { inboundResult: { ok: true }, tokens: 0 };
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      let parsed: unknown;
      if (init?.body instanceof FormData) {
        parsed = init.body;
      } else {
        const raw = typeof init?.body === "string" ? init.body : "{}";
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization");
      const contentType = headers.get("content-type");
      calls.push({
        url,
        body: parsed,
        ...(authorization !== null ? { authorization } : {}),
        ...(contentType !== null ? { contentType } : {}),
      });
      if (url.includes("/tenant_access_token/internal")) {
        state.tokens += 1;
        return jsonResponse({ code: 0, tenant_access_token: `t-${String(state.tokens)}`, expire: 7200 });
      }
      const next = scripted.shift();
      if (next !== undefined) return next();
      if (url.includes("/im/v1/images")) {
        return jsonResponse({ code: 0, data: { image_key: "img_1" } });
      }
      if (url.includes("/im/v1/files")) {
        return jsonResponse({ code: 0, data: { file_key: "file_1" } });
      }
      return jsonResponse(messageReply?.body ?? { code: 0, data: {} }, messageReply?.status ?? 200);
    };
    const sendInbound = async (input: FeishuInbound): Promise<InboundResult> => {
      inbound.push(input);
      return state.inboundResult;
    };
    const warnings: Array<Record<string, unknown>> = [];
    const log = { warn: (fields: Record<string, unknown>) => void warnings.push(fields) };
    const sleep = async (ms: number): Promise<void> => void sleeps.push(ms);
    let eventHandlers: FeishuEventHandlers | undefined;
    let closes = 0;
    const connectEvents = (_creds: { appId: string; appSecret: string }, handlers: FeishuEventHandlers) => {
      eventHandlers = handlers;
      handlers.onState("connected");
      return { close: async (): Promise<void> => { closes += 1; } };
    };
    const channel = createFeishuChannel({ secrets, settings, fetchFn, dataDir, sendInbound, log, now: () => 1, sleep, connectEvents });
    owners.set(channel, (owner) => {
      const current = settings.get(FEISHU_SETTINGS_KEY);
      settings.set(FEISHU_SETTINGS_KEY, { ...(typeof current === "object" ? current : {}), owner: { id: owner, label: null } });
      calls.length = 0;
    });
    const writeMedia = (name: string, content: string | Buffer): void => {
      const dir = join(dataDir, "media");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), content);
    };
    return { channel, inbound, calls, secrets, warnings, scripted, sleeps, state, dataDir, writeMedia, eventHandlers: () => eventHandlers, closes: () => closes };
  }

  it("refreshes the tenant token when the app ID changes without changing the secret", async () => {
    const { channel, calls } = harness();
    await channel.update({ appId: "cli_first", appSecret: "s" });
    await channel.update({ appId: "cli_second" });

    expect(calls.filter((call) => call.url.includes("/tenant_access_token/internal")).map((call) => call.body)).toEqual([
      { app_id: "cli_first", app_secret: "s" },
      { app_id: "cli_second", app_secret: "s" },
    ]);
  });

  it("delivers text from an allowed chat", async () => {
    const { channel, inbound } = harness();
    await enable(channel);
    await deliver(channel, {
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user" },
        message: {
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "你好" }),
        },
      },
    });
    expect(inbound).toEqual([{ botId: "main", text: "你好" }]);
  });

  it("ignores strangers without storing anything; only a pairing code makes a new owner", async () => {
    const { channel, inbound, calls } = harness();
    await enable(channel, "oc_ok");
    const say = (chatId: string, text: string) => deliver(channel, textEvent(chatId, "p2p", text));
    await say("oc_stranger", "hi");
    await say("oc_stranger", "ZZZZZZ");
    await channel.flush();
    expect(inbound).toEqual([]);
    expect(calls).toEqual([]);
    expect(channel.view()).toMatchObject({ owner: { id: "oc_ok" }, pairing: null });

    const code = (await channel.update({ pairing: "start" })).pairing?.code ?? "";
    await say("oc_stranger", code === "ZZZZZZ" ? "YYYYYY" : "ZZZZZZ");
    await say("oc_stranger", ` ${code.toLowerCase()} `);
    await channel.flush();
    expect(channel.view()).toMatchObject({ owner: { id: "oc_stranger", label: null }, pairing: null });
    expect(sentTo(calls)).toEqual(["oc_stranger", "oc_stranger"]);
    const texts = calls.map((call) => (call.body as { content?: string }).content).filter((text) => text !== undefined);
    expect(texts).toEqual([
      JSON.stringify({ text: FEISHU_PAIRING_WRONG_TEXT }),
      JSON.stringify({ text: FEISHU_PAIRED_TEXT }),
    ]);
    await say("oc_ok", "旧主人");
    await say("oc_stranger", "新主人");
    expect(inbound.map((row) => row.text)).toEqual(["新主人"]);
  });

  it("checks credentials with Feishu before storing them, and drops the owner when the app changes", async () => {
    const { channel, secrets } = harness();
    await expect(channel.update({ appId: "cli_1", appSecret: "s" })).resolves.toMatchObject({ configured: true });
    await enable(channel, "oc_1");
    expect(channel.view()).toMatchObject({ enabled: true, configured: true, owner: { id: "oc_1" } });
    await channel.update({ appSecret: "s2" });
    expect(channel.view().owner?.id).toBe("oc_1");
    const moved = await channel.update({ appId: "cli_2" });
    expect(moved).toMatchObject({ owner: null, pairing: { code: expect.any(String) } });
    await channel.update({ appId: "" });
    expect(channel.view()).toMatchObject({ enabled: false, configured: false, pairing: null });
    expect(secrets.getFeishu()).toEqual({});
  });

  it("answers non-text messages in allowed chats without starting a turn", async () => {
    const { channel, inbound, calls } = harness();
    await enable(channel);
    const audio = (chatId: string) => ({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user" },
        message: { chat_id: chatId, chat_type: "p2p", message_type: "audio", content: JSON.stringify({ file_key: "f" }) },
      },
    });
    expect(await deliver(channel, audio("oc_stranger"))).toBeUndefined();
    expect(await deliver(channel, audio("oc_1"))).toBeUndefined();
    await channel.flush();
    const sends = calls.filter((call) => call.url.startsWith(`${FEISHU_OPEN_API}/open-apis/im/v1/messages`));
    expect(sends.map((call) => call.body)).toEqual([
      { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: FEISHU_UNREADABLE_TEXT }) },
    ]);
    expect(inbound).toEqual([]);
  });

  it("sends assistant replies of a Feishu turn to allowed chats", async () => {
    const { channel, calls } = harness();
    await enable(channel);
    await deliver(channel, {
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user" },
        message: {
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "在吗" }),
        },
      },
    });
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m1",
      message: {
        id: "m1",
        botId: "main",
        role: "assistant",
        text: "在的",
        createdAt: 1,
        origin: "feishu",
      },
    });
    await channel.flush();
    expect(calls.some((call) => call.url.startsWith(`${FEISHU_OPEN_API}/open-apis/im/v1/messages`))).toBe(true);
  });

  it("still sends the next turn's answer when the previous turn's send was slow", async () => {
    const { channel, calls, scripted } = harness();
    await enable(channel);
    const ask = (text: string) => deliver(channel, {
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user" },
        message: { chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }) },
      },
    });
    const answer = (id: string, text: string): ServerEvent => ({
      type: "message.end",
      botId: "main",
      messageId: id,
      message: { id, botId: "main", role: "assistant", text, createdAt: 1, origin: "feishu" },
    });
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    scripted.push(async () => {
      await slow;
      return jsonResponse({ code: 0, data: {} });
    });
    await ask("一");
    channel.handleServerEvent(answer("a", "答一"));
    channel.handleServerEvent({ type: "turn.state", botId: "main", state: "idle" });
    await ask("二");
    channel.handleServerEvent(answer("b", "答二"));
    channel.handleServerEvent({ type: "turn.state", botId: "main", state: "idle" });
    release();
    await channel.flush();
    const sent = calls
      .filter((call) => call.url.startsWith(`${FEISHU_OPEN_API}/open-apis/im/v1/messages`))
      .map((call) => JSON.parse((call.body as { content: string }).content) as { text: string })
      .map((content) => content.text);
    expect(sent).toEqual(["答一", "答二"]);
  });

  it("never mirrors group-chat rows into the channel chats", async () => {
    const { channel, calls } = harness();
    await enable(channel);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m2",
      message: {
        id: "m2",
        botId: "main",
        role: "assistant",
        text: "群里说的话",
        roomId: "team",
        origin: "job",
        createdAt: 2,
      },
    });
    await channel.flush();
    expect(calls).toEqual([]);
  });
  const enable = async (channel: ReturnType<typeof harness>["channel"], owner = "oc_1") => {
    await channel.update({ appId: "cli_1", appSecret: "s", botId: "main" });
    await channel.update({ pairing: "cancel" });
    owners.get(channel)?.(owner);
  };
  const textEvent = (chatId: string, chatType: string, text: string) => ({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_type: "user" },
      message: { chat_id: chatId, chat_type: chatType, message_type: "text", content: JSON.stringify({ text }) },
    },
  });
  const proactive = (text: string): ServerEvent => ({
    type: "message.end",
    botId: "main",
    messageId: text,
    message: { id: text, botId: "main", role: "assistant", text, origin: "job", createdAt: 3 },
  });
  const sentTo = (calls: Array<{ url: string; body: unknown }>) =>
    calls
      .filter((call) => call.url.startsWith(`${FEISHU_OPEN_API}/open-apis/im/v1/messages`))
      .map((call) => (call.body as { receive_id: string }).receive_id);

  it("refuses group messages even from an allowed chat, and logs why", async () => {
    const { channel, inbound, calls, warnings } = harness();
    await enable(channel, "oc_group");
    expect(await deliver(channel, textEvent("oc_group", "group", "大家好"))).toBeUndefined();
    expect(inbound).toEqual([]);
    expect(sentTo(calls)).toEqual([]);
    expect(warnings).toEqual([{ chatId: "oc_group", chatType: "group" }]);
  });

  it("sends proactive messages to the owner only, never to a group", async () => {
    const { channel, inbound, calls } = harness();
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "在吗"));
    await deliver(channel, textEvent("oc_group", "group", "我也来"));
    expect(inbound).toEqual([{ botId: "main", text: "在吗" }]);
    channel.handleServerEvent(proactive("后台任务做完了"));
    await channel.flush();
    expect(sentTo(calls)).toEqual(["oc_me"]);
  });

  it.each([200, 403])("reports rejected outbound messages with HTTP %i instead of silently dropping them", async (status) => {
    const { channel, warnings } = harness({ body: { code: 999, msg: "permission denied" }, status });
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "在吗"));
    channel.handleServerEvent(proactive("后台任务做完了"));
    await channel.flush();

    expect(channel.view()).toMatchObject({ status: "error", error: "飞书发信失败：permission denied" });
    expect(warnings).toContainEqual({ err: "飞书发信失败：permission denied", event: "message.end" });
  });

  const sendsOf = (calls: Array<{ url: string; body: unknown; authorization?: string }>) =>
    calls.filter((call) => call.url.startsWith(`${FEISHU_OPEN_API}/open-apis/im/v1/messages`));
  it("tells the owner why a message was not taken and acknowledges it, instead of a redelivery storm", async () => {
    const { channel, calls, state } = harness();
    await enable(channel, "oc_1");
    state.inboundResult = { ok: false, code: "provider_not_ready", message: "请先配置模型" };
    expect(await deliver(channel, textEvent("oc_1", "p2p", "在吗"))).toBeUndefined();
    await channel.flush();
    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "请先配置模型" }) },
    ]);
  });

  it("does not forward web replies after inbound delivery fails", async () => {
    const { channel, calls, state } = harness();
    await enable(channel, "oc_1");
    state.inboundResult = { ok: false, code: "provider_not_ready", message: "请先配置模型" };
    await deliver(channel, textEvent("oc_1", "p2p", "在吗"));
    await channel.flush();

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "web-after-fail",
      message: { id: "web-after-fail", botId: "main", role: "assistant", text: "网页端回复", createdAt: 4 },
    });
    await channel.flush();

    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "请先配置模型" }) },
    ]);
  });

  it("backs off and resends a rate-limited reply", async () => {
    const { channel, calls, scripted, sleeps } = harness();
    await enable(channel, "oc_1");
    await deliver(channel, textEvent("oc_1", "p2p", "你好"));
    scripted.push(
      () => jsonResponse({ code: 230020, msg: "rate limited" }),
      () => jsonResponse({ code: 99991400, msg: "request trigger frequency limit" }, 429),
    );
    channel.handleServerEvent(proactive("限流后送达"));
    await channel.flush();
    expect(sleeps).toEqual([1000, 2000]);
    expect(sendsOf(calls)).toHaveLength(3);
  });

  it("fetches a new tenant token when Feishu rejects the cached one", async () => {
    const { channel, calls, scripted } = harness();
    await enable(channel, "oc_1");
    await deliver(channel, textEvent("oc_1", "p2p", "你好"));
    scripted.push(() => jsonResponse({ code: 99991663, msg: "Invalid access token for authorization" }, 400));
    channel.handleServerEvent(proactive("换了 token"));
    await channel.flush();
    expect(sendsOf(calls).map((call) => call.authorization)).toEqual(["Bearer t-1", "Bearer t-2"]);
  });

  it("does not refetch the tenant token for codes about other tokens", async () => {
    const { channel, calls, scripted, state } = harness();
    await enable(channel, "oc_1");
    await deliver(channel, textEvent("oc_1", "p2p", "你好"));
    // 99991664 is app_access_token, 99991668 user_access_token: neither is the token we send.
    for (const code of [99991664, 99991668]) {
      scripted.push(() => jsonResponse({ code, msg: "other token" }, 400));
      channel.handleServerEvent(proactive(`code ${String(code)}`));
      await channel.flush();
    }
    expect(state.tokens).toBe(1);
    expect(sendsOf(calls)).toHaveLength(2);
  });

  it("gives up after three tries and records the error", async () => {
    const { channel, calls, scripted, warnings } = harness();
    await enable(channel, "oc_1");
    await deliver(channel, textEvent("oc_1", "p2p", "你好"));
    for (let i = 0; i < 3; i += 1) scripted.push(() => jsonResponse({ code: 230020, msg: "rate limited" }));
    channel.handleServerEvent(proactive("发不出去"));
    await channel.flush();
    expect(sendsOf(calls)).toHaveLength(3);
    expect(warnings).toHaveLength(1);
    expect(channel.view().error).toBe("飞书发信失败：rate limited");
  });

  it("splits a long reply on paragraph boundaries", async () => {
    const { channel, calls } = harness();
    await enable(channel, "oc_1");
    await deliver(channel, textEvent("oc_1", "p2p", "长文"));
    const para = "字".repeat(3000);
    channel.handleServerEvent(proactive(`${para}\n\n${para}`));
    await channel.flush();
    const texts = sendsOf(calls).map((call) => {
      const body = call.body as { content: string };
      return (JSON.parse(body.content) as { text: string }).text;
    });
    expect(texts).toEqual([para, para]);
  });

  it("notifies confirmed p2p chats on approval.request including group rooms and ignores other bots", async () => {
    const { channel, calls } = harness();
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "在吗"));

    channel.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-other",
      botId: "other",
      command: "ls",
      reason: "other bot",
    });
    channel.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-room",
      botId: "main",
      command: "pwd",
      reason: "group room",
      roomId: "team",
    });
    channel.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-1",
      botId: "main",
      command: "rm -rf /tmp/test",
      reason: "cleanup",
    });
    await channel.flush();

    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      {
        receive_id: "oc_me",
        msg_type: "text",
        content: JSON.stringify({ text: "需要你确认：pwd。请在网页端处理。" }),
      },
      {
        receive_id: "oc_me",
        msg_type: "text",
        // A reply in this chat expires a private approval, so the notice says so; a room's does not.
        content: JSON.stringify({ text: "需要你确认：rm -rf /tmp/test。请到网页端处理；在这里回复会取消这次操作。" }),
      },
    ]);
  });

  it("notifies confirmed p2p chats on ask.request including group rooms and ignores other bots", async () => {
    const { channel, calls } = harness();
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "在吗"));

    channel.handleServerEvent({
      type: "ask.request",
      askId: "ask-other",
      botId: "other",
      question: "忽略？",
      options: ["是", "否"],
    });
    channel.handleServerEvent({
      type: "ask.request",
      askId: "ask-room",
      botId: "main",
      question: "群里？",
      options: ["A", "B"],
      roomId: "team",
    });
    channel.handleServerEvent({
      type: "ask.request",
      askId: "ask-1",
      botId: "main",
      question: "用哪个方案？",
      options: ["方案 A", "方案 B"],
    });
    await channel.flush();

    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      {
        receive_id: "oc_me",
        msg_type: "text",
        content: JSON.stringify({ text: "有个问题需要你回答：群里？\n选项：A / B。请在网页端回答。" }),
      },
      {
        receive_id: "oc_me",
        msg_type: "text",
        // A reply in this chat is the answer to a private question; a room's waits on the web page.
        content: JSON.stringify({ text: "有个问题需要你回答：用哪个方案？\n选项：方案 A / 方案 B。直接在这里回复就行。" }),
      },
    ]);
  });

  it("appends an attachment notice line to replies with attachments", async () => {
    const { channel, calls } = harness();
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "看看图"));

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-att-1",
      message: {
        id: "m-att-1",
        botId: "main",
        role: "assistant",
        text: "画好了",
        origin: "feishu",
        createdAt: 1,
        attachments: [
          { kind: "image", url: "/api/v1/media/a.png" },
          { kind: "file", url: "/api/v1/media/b.pdf" },
        ],
      },
    });
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-att-2",
      message: {
        id: "m-att-2",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "job",
        createdAt: 2,
        attachments: [{ kind: "image", url: "/api/v1/media/c.png" }],
      },
    });
    await channel.flush();

    expect(
      sendsOf(calls).map((call) => (JSON.parse((call.body as { content: string }).content) as { text: string }).text),
    ).toEqual([
      "画好了",
      "这条回复带有 2 个附件，飞书里暂时看不了，请在网页端查看。",
      "这条回复带有 1 个附件，飞书里暂时看不了，请在网页端查看。",
    ]);
  });

  it("extracts text from both Feishu post shapes and treats empty posts as unreadable", async () => {
    const { channel, inbound, calls } = harness();
    await enable(channel, "oc_1");
    const postEvent = (content: unknown) => ({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user" },
        message: { chat_id: "oc_1", chat_type: "p2p", message_type: "post", content: JSON.stringify(content) },
      },
    });

    await deliver(channel, 
      postEvent({
        title: "周报",
        content: [
          [{ tag: "text", text: "请看" }, { tag: "a", text: "文档", href: "https://example.com" }, { tag: "at", user_id: "ou_1" }],
          [{ tag: "img", image_key: "img_1" }],
          [{ tag: "emotion", emoji_type: "SMILE" }, { tag: "text", text: "第二段" }],
        ],
      }),
    );
    await deliver(channel, 
      postEvent({
        en_us: { title: "English", content: [[{ tag: "text", text: "ignored" }]] },
        zh_cn: { title: "中文标题", content: [[{ tag: "text", text: "优先中文" }]] },
      }),
    );
    await deliver(channel, 
      postEvent({
        en_us: { title: "", content: [[{ tag: "text", text: "fallback locale" }]] },
      }),
    );
    await deliver(channel, 
      postEvent({
        title: "",
        content: [[{ tag: "img", image_key: "img_only" }, { tag: "media", file_key: "m1" }]],
      }),
    );
    await channel.flush();

    expect(inbound.map((item) => item.text)).toEqual([
      "周报\n请看文档\n第二段",
      "中文标题\n优先中文",
      "fallback locale",
    ]);
    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: FEISHU_UNREADABLE_TEXT }) },
    ]);
  });

  it("clears stored.error after a subsequent outbound send succeeds", async () => {
    const { channel, scripted } = harness();
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "在吗"));

    scripted.push(() => jsonResponse({ code: 999, msg: "temporary failure" }, 400));
    channel.handleServerEvent(proactive("第一条"));
    await channel.flush();
    expect(channel.view()).toMatchObject({ status: "error", error: "飞书发信失败：temporary failure" });

    channel.handleServerEvent(proactive("第二条"));
    await channel.flush();
    expect(channel.view().status).toBe("connected");
    expect(channel.view().error).toBeUndefined();
  });

  it("uploads an image attachment and sends an image message without a notice line", async () => {
    const { channel, calls, writeMedia } = harness();
    writeMedia("a.png", Buffer.from("fake-png-bytes"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "画一张图"));

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-img",
      message: {
        id: "m-img",
        botId: "main",
        role: "assistant",
        text: "画好了",
        origin: "feishu",
        createdAt: 1,
        attachments: [{ kind: "image", url: "/api/v1/media/a.png", mimeType: "image/png" }],
      },
    });
    await channel.flush();

    const imCalls = calls.filter((call) => call.url.includes("/open-apis/im/v1/"));
    expect(imCalls).toHaveLength(3);
    expect(imCalls[0]?.url).toContain("/im/v1/messages");
    expect(imCalls[0]?.body).toEqual({
      receive_id: "oc_me",
      msg_type: "text",
      content: JSON.stringify({ text: "画好了" }),
    });

    expect(imCalls[1]?.url).toBe(`${FEISHU_OPEN_API}/open-apis/im/v1/images`);
    expect(imCalls[1]?.contentType).toBeUndefined();
    expect(imCalls[1]?.body).toBeInstanceOf(FormData);
    const form = imCalls[1]?.body as FormData;
    expect(form.get("image_type")).toBe("message");
    expect(form.get("image")).toBeInstanceOf(Blob);

    expect(imCalls[2]?.url).toContain("/im/v1/messages");
    const msgBody = imCalls[2]?.body as { receive_id: string; msg_type: string; content: string };
    expect(msgBody.receive_id).toBe("oc_me");
    expect(msgBody.msg_type).toBe("image");
    expect(JSON.parse(msgBody.content)).toEqual({ image_key: "img_1" });
  });

  it("uploads non-image attachments (file, audio, video) via files API and sends file messages", async () => {
    const { channel, calls, writeMedia } = harness();
    writeMedia("b.pdf", Buffer.from("%PDF-1.4"));
    writeMedia("clip.mp3", Buffer.from("ID3"));
    writeMedia("demo.mp4", Buffer.from("mp4"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "发文件"));

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-files",
      message: {
        id: "m-files",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "feishu",
        createdAt: 1,
        attachments: [
          { kind: "file", url: "/api/v1/media/b.pdf", name: "报告.pdf", mimeType: "application/pdf" },
          { kind: "audio", url: "/api/v1/media/clip.mp3", mimeType: "audio/mpeg" },
          { kind: "video", url: "/api/v1/media/demo.mp4", mimeType: "video/mp4" },
        ],
      },
    });
    await channel.flush();

    const uploads = calls.filter((call) => call.url.includes("/im/v1/files"));
    expect(uploads).toHaveLength(3);
    for (const [index, expectedName] of ["报告.pdf", "clip.mp3", "demo.mp4"].entries()) {
      expect(uploads[index]?.contentType).toBeUndefined();
      expect(uploads[index]?.body).toBeInstanceOf(FormData);
      const form = uploads[index]?.body as FormData;
      expect(form.get("file_type")).toBe("stream");
      expect(form.get("file_name")).toBe(expectedName);
      expect(form.get("file")).toBeInstanceOf(Blob);
    }

    const sends = sendsOf(calls);
    expect(sends).toHaveLength(3);
    for (const send of sends) {
      const body = send.body as { receive_id: string; msg_type: string; content: string };
      expect(body.receive_id).toBe("oc_me");
      expect(body.msg_type).toBe("file");
      expect(JSON.parse(body.content)).toEqual({ file_key: "file_1" });
    }
  });

  it("sends text, delivers surviving attachments, and appends a notice counting only failures", async () => {
    const { channel, calls, scripted, warnings, writeMedia } = harness();
    writeMedia("bad.png", Buffer.from("png"));
    writeMedia("ok.pdf", Buffer.from("pdf"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "两个附件"));

    // Order of calls: text message -> image upload (fails) -> file upload -> file message -> notice text.
    scripted.push(
      () => jsonResponse({ code: 0, data: {} }),
      () => jsonResponse({ code: 234011, msg: "Can't regonnize the image format." }, 400),
    );
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-partial",
      message: {
        id: "m-partial",
        botId: "main",
        role: "assistant",
        text: "请查收",
        origin: "feishu",
        createdAt: 1,
        attachments: [
          { kind: "image", url: "/api/v1/media/bad.png" },
          { kind: "file", url: "/api/v1/media/ok.pdf" },
        ],
      },
    });
    await channel.flush();

    const sends = sendsOf(calls).map((call) => {
      const body = call.body as { msg_type: string; content: string };
      return { msg_type: body.msg_type, content: JSON.parse(body.content) as Record<string, unknown> };
    });
    expect(sends).toEqual([
      { msg_type: "text", content: { text: "请查收" } },
      { msg_type: "file", content: { file_key: "file_1" } },
      { msg_type: "text", content: { text: "这条回复带有 1 个附件，飞书里暂时看不了，请在网页端查看。" } },
    ]);
    expect(warnings).toContainEqual(expect.objectContaining({ chatId: "oc_me", kind: "image" }));
    expect(channel.view().error).toBeUndefined();
  });

  it("shows a missing upload scope in settings until an upload goes through, whatever text gets sent", async () => {
    const { channel, scripted, writeMedia } = harness();
    writeMedia("a.png", Buffer.from("png"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "发图"));
    const reply = (id: string, withImage: boolean): ServerEvent => ({
      type: "message.end",
      botId: "main",
      messageId: id,
      message: {
        id,
        botId: "main",
        role: "assistant",
        text: id,
        origin: "job",
        createdAt: 1,
        ...(withImage ? { attachments: [{ kind: "image" as const, url: "/api/v1/media/a.png" }] } : {}),
      },
    });

    // Text message -> image upload refused for a missing scope -> notice text.
    scripted.push(
      () => jsonResponse({ code: 0, data: {} }),
      () => jsonResponse({ code: 99991672, msg: "Access denied. One of the following scopes is required: [im:resource]" }, 400),
    );
    channel.handleServerEvent(reply("denied", true));
    await channel.flush();
    expect(channel.view()).toMatchObject({ status: "error", error: FEISHU_UPLOAD_DENIED_TEXT });

    // Text alone says nothing about uploads.
    channel.handleServerEvent(reply("text-only", false));
    await channel.flush();
    expect(channel.view()).toMatchObject({ status: "error", error: FEISHU_UPLOAD_DENIED_TEXT });

    channel.handleServerEvent(reply("granted", true));
    await channel.flush();
    expect(channel.view().status).toBe("connected");
    expect(channel.view().error).toBeUndefined();
  });

  it("skips upload and sends a notice when attachment files are missing without setting stored.error", async () => {
    const { channel, calls, warnings } = harness();
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "看看"));

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-missing",
      message: {
        id: "m-missing",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "feishu",
        createdAt: 1,
        attachments: [
          { kind: "image", url: "/api/v1/media/missing-1.png" },
          { kind: "file", url: "/api/v1/media/missing-2.pdf" },
        ],
      },
    });
    await channel.flush();

    expect(calls.filter((call) => call.url.includes("/im/v1/images") || call.url.includes("/im/v1/files"))).toEqual([]);
    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      {
        receive_id: "oc_me",
        msg_type: "text",
        content: JSON.stringify({ text: "这条回复带有 2 个附件，飞书里暂时看不了，请在网页端查看。" }),
      },
    ]);
    expect(warnings).toHaveLength(2);
    expect(channel.view().error).toBeUndefined();
    expect(channel.view().status).toBe("connected");
  });

  it("handles attachment-only replies with no text message on success and only a notice on failure", async () => {
    const { channel, calls, writeMedia } = harness();
    writeMedia("only.png", Buffer.from("png"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "只发图"));

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-only-ok",
      message: {
        id: "m-only-ok",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "feishu",
        createdAt: 1,
        attachments: [{ kind: "image", url: "/api/v1/media/only.png" }],
      },
    });
    await channel.flush();

    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      { receive_id: "oc_me", msg_type: "image", content: JSON.stringify({ image_key: "img_1" }) },
    ]);

    calls.length = 0;
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-only-fail",
      message: {
        id: "m-only-fail",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "job",
        createdAt: 2,
        attachments: [{ kind: "file", url: "/api/v1/media/missing.pdf" }],
      },
    });
    await channel.flush();

    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      {
        receive_id: "oc_me",
        msg_type: "text",
        content: JSON.stringify({ text: "这条回复带有 1 个附件，飞书里暂时看不了，请在网页端查看。" }),
      },
    ]);
  });

  it("backs off and retries an upload on 429 / 230020 with a fresh FormData", async () => {
    const { channel, calls, scripted, sleeps, writeMedia } = harness();
    writeMedia("retry.png", Buffer.from("png"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "限流"));

    scripted.push(() => jsonResponse({ code: 230020, msg: "rate limited" }, 429));
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-upload-429",
      message: {
        id: "m-upload-429",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "feishu",
        createdAt: 1,
        attachments: [{ kind: "image", url: "/api/v1/media/retry.png" }],
      },
    });
    await channel.flush();

    const uploads = calls.filter((call) => call.url.includes("/im/v1/images"));
    expect(uploads).toHaveLength(2);
    expect(uploads[0]?.body).not.toBe(uploads[1]?.body);
    expect(sleeps).toEqual([1000]);
    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      { receive_id: "oc_me", msg_type: "image", content: JSON.stringify({ image_key: "img_1" }) },
    ]);
  });

  it("refreshes the tenant token and retries an upload on 99991663", async () => {
    const { channel, calls, scripted, writeMedia } = harness();
    writeMedia("doc.pdf", Buffer.from("pdf"));
    await enable(channel, "oc_me");
    await deliver(channel, textEvent("oc_me", "p2p", "换 token"));

    scripted.push(() => jsonResponse({ code: 99991663, msg: "Invalid access token for authorization" }, 400));
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m-upload-token",
      message: {
        id: "m-upload-token",
        botId: "main",
        role: "assistant",
        text: "",
        origin: "feishu",
        createdAt: 1,
        attachments: [{ kind: "file", url: "/api/v1/media/doc.pdf" }],
      },
    });
    await channel.flush();

    const uploads = calls.filter((call) => call.url.includes("/im/v1/files"));
    expect(uploads.map((call) => call.authorization)).toEqual(["Bearer t-1", "Bearer t-2"]);
    expect(uploads[0]?.body).not.toBe(uploads[1]?.body);
    expect(sendsOf(calls).map((call) => call.body)).toEqual([
      { receive_id: "oc_me", msg_type: "file", content: JSON.stringify({ file_key: "file_1" }) },
    ]);
  });
});
