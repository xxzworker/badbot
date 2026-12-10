import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxRepo, migrate, openDb } from "@pibot/core";
import {
  API_BASE,
  CSRF_HEADER,
  SESSION_COOKIE,
  type BotConfigView,
  type ServerEvent,
  type TelegramChannelView,
} from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_BOT } from "../config.js";
import type {
  ApiTokenRecord,
  ApiTokensRepoLike,
  AppStoreLike,
  AuthSessionRecord,
  AuthSessionsRepoLike,
  BotsRepoLike,
  BotRuntimeLike,
  BotSessionLike,
  BusyState,
  DecideInbound,
  OwnerRecord,
  OwnerRepoLike,
  SessionPoolLike,
  SettingsRepoLike,
  UsageRepoLike,
} from "../contracts.js";
import { FileSecretsStore } from "../secrets.js";
import { createPibotServer, type PibotServer } from "../server.js";
import {
  createTelegramChannel,
  splitTelegramText,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_HELP_TEXT,
  TELEGRAM_PAIRED_TEXT,
  TELEGRAM_PAIRING_IDLE_TEXT,
  TELEGRAM_PAIRING_WRONG_TEXT,
  TELEGRAM_SETTINGS_KEY,
  TELEGRAM_TEXT_LIMIT,
  TELEGRAM_UNREADABLE_TEXT,
  TELEGRAM_VOICE_UNCONFIGURED_TEXT,
  TELEGRAM_VIDEO_TOO_LARGE_TEXT,
  type InboundResult,
  type TelegramChannel,
  type TelegramInbound,
} from "./telegram.js";

class MemorySettings implements SettingsRepoLike {
  readonly rows = new Map<string, unknown>();
  get(key: string): unknown {
    return this.rows.get(key);
  }
  set(key: string, value: unknown): void {
    this.rows.set(key, value);
  }
}

class FakeTelegram {
  readonly calls: Array<{ method: string; body: unknown }> = [];
  readonly sent: Array<{ chat_id: string; text: string; reply_markup?: unknown }> = [];
  readonly photos: Array<{ chat_id: string; caption?: string; hasFile: boolean }> = [];
  readonly uploads: Array<{ method: string; field: string; caption?: string }> = [];
  readonly answered: string[] = [];
  readonly offsets: unknown[] = [];
  /** Canned outcomes per Bot API method, used up before the normal reply. */
  readonly scripted = new Map<string, Array<() => Response | Promise<Response>>>();
  /** getFile results by file id; the bytes are served at the file URL. */
  readonly files = new Map<string, { path: string; bytes: Buffer }>();
  private readonly waiters: Array<{
    resolve: (updates: unknown[]) => void;
    reject: (error: unknown) => void;
  }> = [];

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "stt.example") {
      return Response.json({ text: "听见了", segments: [{ start: 0, text: "听见了" }] });
    }
    if (url.pathname.startsWith("/file/")) {
      const file = [...this.files.values()].find((entry) => url.pathname.endsWith(`/${entry.path}`));
      return file === undefined ? new Response("missing", { status: 404 }) : new Response(new Uint8Array(file.bytes));
    }
    const method = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
    const body = await readInitBody(init);
    this.calls.push({ method, body });
    const scripted = this.scripted.get(method)?.shift();
    if (scripted !== undefined) return scripted();
    if (method === "getFile") {
      const fileId = isRecord(body) ? String(body["file_id"] ?? "") : "";
      const file = this.files.get(fileId);
      if (file === undefined) return Response.json({ ok: false, description: "file is too big" }, { status: 400 });
      return Response.json({ ok: true, result: { file_id: fileId, file_path: file.path, file_size: file.bytes.length } });
    }
    if (method === "getUpdates") {
      this.offsets.push(isRecord(body) ? body["offset"] : undefined);
      if (init?.signal?.aborted === true) throw abortError();
      const updates = await new Promise<unknown[]>((resolve, reject) => {
        const waiter = { resolve, reject };
        const onAbort = (): void => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(abortError());
        };
        init?.signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(waiter);
      });
      return Response.json({ ok: true, result: updates });
    }
    if (method === "getMe") {
      return Response.json({ ok: true, result: { id: 1, is_bot: true, username: "pibot_test", first_name: "pibot" } });
    }
    if (method === "sendMessage") {
      const record = isRecord(body) ? body : {};
      this.sent.push({
        chat_id: String(record["chat_id"] ?? ""),
        text: String(record["text"] ?? ""),
        ...(record["reply_markup"] !== undefined ? { reply_markup: record["reply_markup"] } : {}),
      });
      return Response.json({ ok: true, result: { message_id: this.sent.length } });
    }
    if (method === "sendPhoto") {
      const record = isRecord(body) ? body : {};
      const photo: { chat_id: string; caption?: string; hasFile: boolean } = {
        chat_id: String(record["chat_id"] ?? ""),
        hasFile: record["photo"] !== undefined,
      };
      if (typeof record["caption"] === "string") photo.caption = record["caption"];
      this.photos.push(photo);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (method === "sendVideo" || method === "sendAudio" || method === "sendDocument") {
      const record = isRecord(body) ? body : {};
      const field = ["video", "audio", "document"].find((name) => record[name] !== undefined) ?? "";
      this.uploads.push({ method, field, ...(typeof record["caption"] === "string" ? { caption: record["caption"] } : {}) });
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (method === "setMyCommands" || method === "deleteWebhook") {
      return Response.json({ ok: true, result: true });
    }
    if (method === "sendChatAction") {
      return Response.json({ ok: true, result: true });
    }
    if (method === "answerCallbackQuery") {
      const record = isRecord(body) ? body : {};
      this.answered.push(String(record["callback_query_id"] ?? ""));
      return Response.json({ ok: true, result: true });
    }
    return Response.json({ ok: false, description: `unknown method ${method}` }, { status: 404 });
  };

  get pendingPolls(): number {
    return this.waiters.length;
  }

  async push(updates: unknown[]): Promise<void> {
    await waitFor(() => this.waiters.length > 0);
    const waiter = this.waiters.shift();
    waiter?.resolve(updates);
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readInitBody(init?: RequestInit): Promise<unknown> {
  if (init?.body === undefined) return undefined;
  if (typeof init.body === "string") {
    try {
      return JSON.parse(init.body) as unknown;
    } catch {
      return init.body;
    }
  }
  if (typeof FormData !== "undefined" && init.body instanceof FormData) {
    const record: Record<string, string> = {};
    init.body.forEach((value, key) => {
      record[key] = typeof value === "string" ? value : "[file]";
    });
    return record;
  }
  return undefined;
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function stored(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    botId: "main",
    owner: { id: "111", label: null },
    botUsername: "pibot_test",
    ...overrides,
  };
}

interface ChannelHarness {
  channel: TelegramChannel;
  settings: MemorySettings;
  secrets: FileSecretsStore;
  inbound: TelegramInbound[];
  approvals: Array<{ id: string; decision: "allow" | "allow-chat" | "deny" }>;
  asks: Array<{ id: string; answer: string }>;
  resets: string[];
  compacts: string[];
  aborts: string[];
  api: FakeTelegram;
  dir: string;
  warnings: Array<Record<string, unknown>>;
  sleeps: number[];
}

const dirs: string[] = [];
const channels: TelegramChannel[] = [];

afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeChannel(
  overrides: {
    resetConversation?: (botId: string) => Promise<InboundResult>;
    compactConversation?: (botId: string) => Promise<InboundResult>;
    sendInbound?: (input: TelegramInbound) => Promise<InboundResult>;
  } = {},
): ChannelHarness {
  const dir = mkdtempSync(join(tmpdir(), "pibot-tg-"));
  dirs.push(dir);
  const settings = new MemorySettings();
  const secrets = new FileSecretsStore(join(dir, "secrets.json"), {});
  secrets.setTelegramToken("123:abc");
  settings.set(TELEGRAM_SETTINGS_KEY, stored());
  const inbound: TelegramInbound[] = [];
  const approvals: Array<{ id: string; decision: "allow" | "allow-chat" | "deny" }> = [];
  const asks: Array<{ id: string; answer: string }> = [];
  const resets: string[] = [];
  const compacts: string[] = [];
  const aborts: string[] = [];
  const api = new FakeTelegram();
  const warnings: Array<Record<string, unknown>> = [];
  const sleeps: number[] = [];
  const channel = createTelegramChannel({
    log: { warn: (fields) => void warnings.push(fields) },
    secrets,
    settings,
    fetchFn: api.fetch,
    dataDir: dir,
    pollTimeoutSec: 0,
    sleep: async (ms) => void sleeps.push(ms),
    sendInbound: async (input): Promise<InboundResult> => {
      inbound.push(input);
      return overrides.sendInbound ? overrides.sendInbound(input) : { ok: true };
    },
    resolveApproval: (id, decision) => {
      approvals.push({ id, decision });
      return true;
    },
    resolveAsk: (id, answer) => {
      asks.push({ id, answer });
      return true;
    },
    resetConversation: async (botId) => {
      resets.push(botId);
      return overrides.resetConversation ? overrides.resetConversation(botId) : { ok: true };
    },
    compactConversation: async (botId) => {
      compacts.push(botId);
      return overrides.compactConversation ? overrides.compactConversation(botId) : { ok: true };
    },
    abortTurn: async (botId) => {
      aborts.push(botId);
    },
  });
  channels.push(channel);
  return { channel, settings, secrets, inbound, approvals, asks, resets, compacts, aborts, api, dir, warnings, sleeps };
}

describe("splitTelegramText", () => {
  it("returns empty for empty input and splits on paragraph boundaries", () => {
    expect(splitTelegramText("")).toEqual([]);
    expect(splitTelegramText("hello")).toEqual(["hello"]);
    const para = "x".repeat(2000);
    const text = `${para}\n\n${para}\n\n${para}`;
    const chunks = splitTelegramText(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= TELEGRAM_TEXT_LIMIT)).toBe(true);
    expect(chunks.join("\n\n")).toBe(text);
  });
});

describe("TelegramChannel", () => {
  it("ignores strangers without storing anything; only a pairing code makes a new owner", async () => {
    const { channel, inbound, api, settings } = makeChannel();
    channel.start();
    await api.push([{ update_id: 1, message: { chat: { id: 999, type: "private" }, text: "hello" } }]);
    await api.push([{ update_id: 2, message: { chat: { id: 999, type: "private" }, text: "/start" } }]);
    await waitFor(() => api.sent.length === 1);
    expect(api.sent[0]).toEqual({ chat_id: "999", text: TELEGRAM_PAIRING_IDLE_TEXT });
    expect(settings.get(TELEGRAM_SETTINGS_KEY)).toEqual(stored());
    expect(inbound).toEqual([]);

    const started = await channel.update({ pairing: "start" });
    const code = started.pairing?.code ?? "";
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    await api.push([{ update_id: 3, message: { chat: { id: 999, type: "private" }, text: "/start AAAAAA" } }]);
    await waitFor(() => api.sent.length === 2);
    expect(api.sent[1]?.text).toBe(code === "AAAAAA" ? TELEGRAM_PAIRED_TEXT : TELEGRAM_PAIRING_WRONG_TEXT);
    await api.push([
      {
        update_id: 4,
        message: {
          chat: { id: 999, type: "private" },
          from: { id: 999, first_name: "张三", username: "zhangsan" },
          text: `/start ${code.toLowerCase()}`,
        },
      },
    ]);
    await waitFor(() => channel.view().owner?.id === "999");
    expect(channel.view()).toMatchObject({ owner: { id: "999", label: "张三 (@zhangsan)" }, pairing: null });
    expect(api.sent.at(-1)).toEqual({ chat_id: "999", text: TELEGRAM_PAIRED_TEXT });

    // The new owner replaces the old one.
    await api.push([
      { update_id: 5, message: { chat: { id: 111, type: "private" }, text: "旧主人" } },
      { update_id: 6, message: { chat: { id: 999, type: "private" }, text: "新主人" } },
    ]);
    await waitFor(() => inbound.length === 1);
    expect(inbound.map((row) => row.text)).toEqual(["新主人"]);
  });

  it("closes a pairing window after five wrong codes", async () => {
    const { channel, api } = makeChannel();
    channel.start();
    const code = (await channel.update({ pairing: "start" })).pairing?.code ?? "";
    const wrong = code === "BBBBBB" ? "CCCCCC" : "BBBBBB";
    await api.push(
      [1, 2, 3, 4, 5].map((id) => ({ update_id: id, message: { chat: { id: 999, type: "private" }, text: wrong } })),
    );
    await waitFor(() => api.sent.length === 5);
    expect(channel.view().pairing).toBeNull();
    await api.push([{ update_id: 6, message: { chat: { id: 999, type: "private" }, text: code } }]);
    // The next poll confirms update 6, so it was handled.
    await waitFor(() => api.offsets.includes(7));
    expect(channel.view().owner?.id).toBe("111");
  });

  it("checks a new token with getMe before storing it, and keeps the old one when Telegram refuses", async () => {
    const { channel, api, secrets } = makeChannel();
    api.scripted.set("getMe", [() => Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 })]);
    await expect(channel.update({ token: "999:bad" })).rejects.toMatchObject({ statusCode: 400, message: "Bot Token 无效，请重新填写" });
    expect(secrets.getTelegramToken()).toBe("123:abc");

    await channel.update({ token: "", enabled: false });
    expect(channel.view()).toMatchObject({ configured: false, enabled: false, botUsername: null, owner: { id: "111" } });
    const connected = await channel.update({ token: "456:good" });
    expect(connected).toMatchObject({ configured: true, enabled: true, botUsername: "pibot_test", pairing: null });
  });

  it("turns an allowed inbound text into a user message for the configured bot", async () => {
    const { channel, inbound, api } = makeChannel();
    channel.start();
    await api.push([
      {
        update_id: 7,
        message: { message_id: 12, chat: { id: 111, type: "private" }, text: "从电报来的" },
      },
    ]);
    await waitFor(() => inbound.length === 1);
    expect(inbound[0]).toMatchObject({ botId: "main", text: "从电报来的" });
    expect(inbound[0]?.channelMessageId).toBeDefined();
  });

  it("answers unreadable media once in allowed private chats without starting a turn", async () => {
    const { channel, inbound, api, settings, warnings } = makeChannel();
    channel.start();
    await api.push([
      { update_id: 1, message: { chat: { id: 999, type: "private" }, voice: { file_id: "v0", duration: 2 } } },
      { update_id: 2, message: { chat: { id: -200, type: "group" }, new_chat_members: [{ id: 5 }] } },
      { update_id: 3, message: { chat: { id: 111, type: "private" }, voice: { file_id: "v1", duration: 3 } } },
      { update_id: 4, message: { chat: { id: -200, type: "group" }, document: { file_id: "d1" } } },
    ]);
    await waitFor(() => warnings.length === 2);
    expect(api.sent).toEqual([{ chat_id: "111", text: TELEGRAM_VOICE_UNCONFIGURED_TEXT }]);
    expect(api.calls.some((call) => call.method === "getFile")).toBe(false);
    expect(inbound).toEqual([]);
  });

  it("downloads and transcribes Telegram voice before sending it to the bot", async () => {
    const { channel, inbound, api, settings } = makeChannel();
    settings.set("provider:transcribe", { baseUrl: "https://stt.example/v1" });
    api.files.set("voice", { path: "voice/file.ogg", bytes: Buffer.from("ogg-bytes") });
    channel.start();
    await api.push([
      { update_id: 1, message: { chat: { id: 111, type: "private" }, voice: { file_id: "voice", duration: 2 } } },
    ]);
    await waitFor(() => inbound.length === 1);
    expect(inbound[0]).toMatchObject({ botId: "main", text: "[语音] 听见了" });
    expect(api.sent).toEqual([]);
    expect(api.calls.some((call) => call.method === "getFile")).toBe(true);
  });

  it("rejects an oversized Telegram voice without downloading it", async () => {
    const { channel, inbound, api } = makeChannel();
    channel.start();
    await api.push([
      { update_id: 1, message: { chat: { id: 111, type: "private" }, voice: { file_id: "big", file_size: 21 * 1024 * 1024 } } },
    ]);
    await waitFor(() => api.sent.length === 1);
    expect(api.sent[0]?.text).toBe("语音超过 20 MB，我收不到；压缩后再发吧。");
    expect(api.calls.some((call) => call.method === "getFile")).toBe(false);
    expect(inbound).toEqual([]);
  });

  it("downloads videos, video notes and GIF animations as video attachments", async () => {
    const { channel, inbound, api, dir } = makeChannel();
    api.files.set("vid", { path: "videos/file_1.mp4", bytes: Buffer.from("mp4-bytes") });
    api.files.set("gif", { path: "animations/file_2.mp4", bytes: Buffer.from("gif-bytes") });
    channel.start();
    await api.push([
      {
        update_id: 1,
        message: {
          chat: { id: 111, type: "private" },
          caption: "这里发生了什么",
          video: { file_id: "vid", mime_type: "video/mp4", file_size: 9, file_name: "猫.mp4" },
        },
      },
      {
        update_id: 2,
        message: {
          chat: { id: 111, type: "private" },
          animation: { file_id: "gif", mime_type: "video/mp4" },
          document: { file_id: "gif", mime_type: "video/mp4" },
        },
      },
    ]);
    await waitFor(() => inbound.length === 2);
    expect(inbound[0]).toMatchObject({
      botId: "main",
      text: "这里发生了什么",
      attachments: [{ kind: "video", name: "猫.mp4", mimeType: "video/mp4" }],
    });
    expect(inbound[1]?.text).toBe("");
    const url = inbound[0]?.attachments?.[0]?.url ?? "";
    expect(url).toMatch(new RegExp(`^${API_BASE}/media/[0-9a-f-]+\\.mp4$`));
    expect(readFileSync(join(dir, "media", url.slice(url.lastIndexOf("/") + 1)), "utf8")).toBe("mp4-bytes");
    expect(api.sent).toEqual([]);
  });

  it("says a video over the 20 MB Bot API cap is too large without downloading it", async () => {
    const { channel, inbound, api } = makeChannel();
    channel.start();
    await api.push([
      {
        update_id: 1,
        message: { chat: { id: 111, type: "private" }, video_note: { file_id: "big", file_size: 21 * 1024 * 1024 } },
      },
    ]);
    await waitFor(() => api.sent.length === 1);
    expect(api.sent[0]).toEqual({ chat_id: "111", text: TELEGRAM_VIDEO_TOO_LARGE_TEXT });
    expect(api.calls.some((call) => call.method === "getFile")).toBe(false);
    expect(inbound).toEqual([]);
  });

  it("refuses group and supergroup messages even when allowed, logs them, and still serves the private chat", async () => {
    const { channel, inbound, api, settings, warnings } = makeChannel();
    channel.start();
    await api.push([
      { update_id: 1, message: { chat: { id: -200, type: "group" }, text: "群里有人冒充主人" } },
      { update_id: 2, message: { chat: { id: -100300, type: "supergroup" }, text: "/start" } },
      { update_id: 3, message: { chat: { id: 111, type: "private" }, text: "私聊照常" } },
    ]);
    await waitFor(() => inbound.length === 1);
    expect(inbound.map((row) => row.text)).toEqual(["私聊照常"]);
    expect(warnings).toEqual([
      { chatId: "-200", chatType: "group" },
      { chatId: "-100300", chatType: "supergroup" },
    ]);
    expect(api.sent).toEqual([]);
  });

  it("turns an old allowlist into an owner: its first private chat, never a group", async () => {
    const { channel, api, settings } = makeChannel();
    settings.set(TELEGRAM_SETTINGS_KEY, stored({ owner: undefined, allowedChatIds: ["-200", "111", "222"], lastUnknownChatId: "999" }));
    expect(channel.view().owner).toEqual({ id: "111", label: null });
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "j1",
      message: { id: "j1", botId: "main", role: "assistant", text: "后台任务做完了", origin: "job", createdAt: 1 },
    });
    await channel.flush();
    expect(api.sent).toEqual([{ chat_id: "111", text: "后台任务做完了" }]);
  });

  it("keeps the update cursor in memory and starts from Telegram's unconfirmed queue", async () => {
    const { channel, settings, api } = makeChannel();
    // A stored high-water mark from an older version must not be sent: after a week without
    // updates Telegram restarts IDs at a random value below it and would drop every message.
    settings.set(TELEGRAM_SETTINGS_KEY, stored({ updateOffset: 900_001 }));
    channel.start();
    await api.push([{ update_id: 41, message: { chat: { id: 111, type: "private" }, text: "one" } }]);
    await waitFor(() => api.offsets.length >= 2);
    expect(api.offsets.slice(0, 2)).toEqual([undefined, 42]);
    await channel.stop();
    expect(settings.get(TELEGRAM_SETTINGS_KEY)).not.toHaveProperty("updateOffset", 42);
    channel.start();
    await waitFor(() => api.offsets.length >= 3);
    expect(api.offsets[2]).toBeUndefined();
  });

  it("skips an update that throws instead of retrying it forever", async () => {
    const { channel, api, inbound, warnings } = makeChannel();
    api.scripted.set("answerCallbackQuery", [
      () => Response.json({ ok: false, error_code: 400, description: "Bad Request: query is too old" }, { status: 400 }),
    ]);
    channel.start();
    await api.push([
      { update_id: 7, callback_query: { id: "cb-old", data: "allow:a1", from: { id: 111 }, message: { chat: { id: 111, type: "private" } } } },
      { update_id: 8, message: { chat: { id: 111, type: "private" }, text: "still here" } },
    ]);
    await waitFor(() => api.offsets.length >= 2);
    expect(api.offsets[1]).toBe(9);
    expect(inbound.map((row) => row.text)).toEqual(["still here"]);
    expect(warnings).toContainEqual(expect.objectContaining({ updateId: 7 }));
  });

  it("clears a leftover webhook before polling and explains a 409 conflict", async () => {
    const { channel, api } = makeChannel();
    api.scripted.set("getUpdates", [
      () => Response.json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" }, { status: 409 }),
    ]);
    channel.start();
    await waitFor(() => api.calls.filter((call) => call.method === "deleteWebhook").length >= 2);
    const methods = api.calls.map((call) => call.method).filter((method) => method !== "setMyCommands" && method !== "getMe");
    expect(methods.slice(0, 3)).toEqual(["deleteWebhook", "getUpdates", "deleteWebhook"]);
    expect(api.calls.find((call) => call.method === "deleteWebhook")?.body).toEqual({ drop_pending_updates: false });
  });

  it("shows a Chinese status for a revoked token, a second poller or a dead connection", async () => {
    for (const [code, text] of [
      [401, "Bot Token 无效，请重新填写"],
      [409, "另一个程序正在用这个 Bot Token 收消息，请先停掉它"],
      [0, "连接 Telegram 超时，正在重试"],
    ] as const) {
      const { channel, api } = makeChannel();
      api.scripted.set("getUpdates", [
        () => {
          if (code === 0) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
          return Response.json({ ok: false, error_code: code, description: "x" }, { status: code });
        },
      ]);
      channel.start();
      // The retry poll hangs in the fake, so the status stays on the error.
      await waitFor(() => channel.view().status === "error");
      expect(channel.view().error).toBe(text);
    }
  });

  it("keeps polling when setMyCommands fails", async () => {
    const { channel, api, inbound, warnings } = makeChannel();
    api.scripted.set("setMyCommands", [
      () => Response.json({ ok: false, error_code: 400, description: "Bad Request: BOT_COMMANDS_TOO_MUCH" }, { status: 400 }),
    ]);
    channel.start();
    await api.push([{ update_id: 1, message: { chat: { id: 111, type: "private" }, text: "hi" } }]);
    await waitFor(() => inbound.length === 1);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("waits out a 429 retry_after and resends the reply", async () => {
    const { channel, api, sleeps } = makeChannel();
    api.scripted.set("sendMessage", [
      () => Response.json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 3", parameters: { retry_after: 3 } }, { status: 429 }),
    ]);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "r1",
      message: { id: "r1", botId: "main", role: "assistant", text: "限流后送达", origin: "wakeup", createdAt: 1 },
    });
    await channel.flush();
    expect(sleeps).toEqual([3000]);
    expect(api.sent.map((row) => row.text)).toEqual(["限流后送达"]);
  });

  it("resends after a refused connection but never after a request that may have arrived", async () => {
    const { channel, api, warnings } = makeChannel();
    const refused = (): Response => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    };
    const reset = (): Response => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    };
    api.scripted.set("sendMessage", [refused, reset]);
    const send = (id: string, text: string): void =>
      channel.handleServerEvent({
        type: "message.end",
        botId: "main",
        messageId: id,
        message: { id, botId: "main", role: "assistant", text, origin: "wakeup", createdAt: 1 },
      });
    send("n1", "第一条");
    send("n2", "第二条");
    await channel.flush();
    // The refused try is resent; the reset one may have been delivered, so it is not.
    expect(api.sent.map((row) => row.text)).toEqual(["第二条"]);
    expect(api.calls.filter((call) => call.method === "sendMessage")).toHaveLength(3);
    expect(warnings).toContainEqual(expect.objectContaining({ chatId: "111" }));
  });

  it("sends the caption as text when its media fails, and still sends the other media", async () => {
    const { channel, api, dir, warnings } = makeChannel();
    mkdirSync(join(dir, "media"), { recursive: true });
    writeFileSync(join(dir, "media", "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dir, "media", "b.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    api.scripted.set("sendPhoto", [
      () => Response.json({ ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" }, { status: 400 }),
    ]);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "m1",
      message: {
        id: "m1",
        botId: "main",
        role: "assistant",
        text: "两张图",
        origin: "wakeup",
        createdAt: 1,
        attachments: [
          { kind: "image", url: `${API_BASE}/media/a.png`, mimeType: "image/png" },
          { kind: "image", url: `${API_BASE}/media/b.png`, mimeType: "image/png" },
        ],
      },
    });
    await channel.flush();
    expect(api.sent.map((row) => row.text)).toEqual(["两张图"]);
    expect(api.photos).toHaveLength(1);
    expect(warnings).toContainEqual(expect.objectContaining({ kind: "image" }));
  });

  it("never sends an empty message for a blanked silent reply", async () => {
    const { channel, api } = makeChannel();
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "a0",
      message: { id: "a0", botId: "main", role: "assistant", text: "", origin: "wakeup", createdAt: 1 },
    });
    await channel.flush();
    expect(api.sent).toEqual([]);
  });

  it("splits long proactive outbound on paragraph boundaries and skips web-originated turns", async () => {
    const { channel, api } = makeChannel();
    const para = "p".repeat(2000);
    const text = `${para}\n\n${para}\n\n${para}`;
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "a1",
      message: {
        id: "a1",
        botId: "main",
        role: "assistant",
        text,
        origin: "wakeup",
        createdAt: 1,
      },
    });
    await channel.flush();
    expect(api.sent.length).toBeGreaterThan(1);
    expect(api.sent.every((row) => row.chat_id === "111")).toBe(true);
    expect(api.sent.every((row) => row.text.length <= TELEGRAM_TEXT_LIMIT)).toBe(true);
    expect(api.sent.map((row) => row.text).join("\n\n")).toBe(text);

    const before = api.sent.length;
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "a2",
      message: {
        id: "a2",
        botId: "main",
        role: "assistant",
        text: "from the web UI",
        createdAt: 2,
      },
    });
    await channel.flush();
    expect(api.sent.length).toBe(before);
  });

  it("mirrors assistant replies of a Telegram turn to allowed chats", async () => {
    const { channel, api, inbound } = makeChannel();
    channel.start();
    await api.push([
      {
        update_id: 8,
        message: { chat: { id: 111, type: "private" }, text: "hi" },
      },
    ]);
    await waitFor(() => inbound.length === 1);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "a3",
      message: {
        id: "a3",
        botId: "main",
        role: "assistant",
        text: "telegram reply",
        createdAt: 3,
      },
    });
    await channel.flush();
    expect(api.sent.map((row) => row.text)).toContain("telegram reply");
  });

  it("does not forward web replies after inbound delivery fails", async () => {
    const { channel, api } = makeChannel({
      sendInbound: async () => ({ ok: false, code: "provider_not_ready", message: "请先配置模型" }),
    });
    channel.start();
    await api.push([{ update_id: 80, message: { chat: { id: 111, type: "private" }, text: "在吗" } }]);
    await waitFor(() => api.sent.some((row) => row.text === "请先配置模型"));

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "web-after-fail",
      message: { id: "web-after-fail", botId: "main", role: "assistant", text: "网页端的回复", createdAt: 1 },
    });
    await channel.flush();
    expect(api.sent.map((row) => row.text)).toEqual(["请先配置模型"]);
  });

  it("forwards group-chat approval and ask cards to private chats", async () => {
    const { channel, api } = makeChannel();
    channel.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-room",
      botId: "main",
      command: "git status",
      reason: "room check",
      roomId: "team",
    });
    channel.handleServerEvent({
      type: "ask.request",
      askId: "ask-room",
      botId: "main",
      question: "群里选哪个？",
      options: ["A", "B"],
      roomId: "team",
    });
    await channel.flush();
    expect(api.sent.map((row) => row.text)).toEqual(["需要你确认：git status", "群里选哪个？"]);
  });

  it("records outbound errors in view() and clears them on the next successful send", async () => {
    const { channel, api } = makeChannel();
    api.scripted.set("sendMessage", [
      () => Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 }),
    ]);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "fail-1",
      message: { id: "fail-1", botId: "main", role: "assistant", text: "第一条", origin: "wakeup", createdAt: 1 },
    });
    await channel.flush();
    expect(channel.view().status).toBe("error");
    expect(channel.view().error).toBe("Forbidden: bot was blocked by the user");

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "ok-2",
      message: { id: "ok-2", botId: "main", role: "assistant", text: "第二条", origin: "wakeup", createdAt: 2 },
    });
    await channel.flush();
    expect(channel.view().status).toBe("off");
    expect(channel.view().error).toBeUndefined();
  });

  it("still sends the next turn's answer when the previous turn's send was slow", async () => {
    const { channel, api, inbound } = makeChannel();
    channel.start();
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    api.scripted.set("sendMessage", [async () => {
      await slow;
      return Response.json({ ok: true, result: { message_id: 1 } });
    }]);
    const answer = (id: string, text: string): ServerEvent => ({
      type: "message.end",
      botId: "main",
      messageId: id,
      message: { id, botId: "main", role: "assistant", text, createdAt: 1 },
    });
    await api.push([{ update_id: 8, message: { chat: { id: 111, type: "private" }, text: "一" } }]);
    await waitFor(() => inbound.length === 1);
    channel.handleServerEvent(answer("a", "答一"));
    channel.handleServerEvent({ type: "turn.state", botId: "main", state: "idle" });
    await api.push([{ update_id: 9, message: { chat: { id: 111, type: "private" }, text: "二" } }]);
    await waitFor(() => inbound.length === 2);
    channel.handleServerEvent(answer("b", "答二"));
    channel.handleServerEvent({ type: "turn.state", botId: "main", state: "idle" });
    release();
    await channel.flush();
    const sent = api.calls
      .filter((call) => call.method === "sendMessage")
      .map((call) => (isRecord(call.body) ? String(call.body["text"]) : ""));
    expect(sent).toEqual(["答一", "答二"]);
  });

  it("never mirrors group-chat rows into the channel chats", async () => {
    const { channel, api } = makeChannel();
    channel.handleServerEvent({
      type: "turn.state",
      botId: "main",
      state: "running",
      roomId: "team",
    });
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "a4",
      message: {
        id: "a4",
        botId: "main",
        role: "assistant",
        text: "群里说的话",
        roomId: "team",
        origin: "job",
        createdAt: 4,
      },
    });
    await channel.flush();
    expect(api.sent).toEqual([]);
    expect(api.calls).toEqual([]);
  });

  it("forwards a message_user bubble before the final Telegram reply", async () => {
    const { channel, api, inbound } = makeChannel();
    channel.start();
    await api.push([
      {
        update_id: 81,
        message: { chat: { id: 111, type: "private" }, text: "开始处理" },
      },
    ]);
    await waitFor(() => inbound.length === 1);

    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "bubble-1",
      message: {
        id: "bubble-1",
        botId: "main",
        role: "assistant",
        text: "我先汇报一下进度",
        createdAt: 4,
      },
    });
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "reply-1",
      message: {
        id: "reply-1",
        botId: "main",
        role: "assistant",
        text: "处理完成",
        createdAt: 5,
      },
    });
    await channel.flush();

    expect(api.sent.map((row) => row.text)).toEqual(["我先汇报一下进度", "处理完成"]);
  });

  it("resolves an approval callback through the injected gate", async () => {
    const { channel, api, approvals } = makeChannel();
    channel.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-1",
      botId: "main",
      command: "rm -rf tmp",
      reason: "danger",
    });
    await channel.flush();
    expect(api.sent[0]?.text).toBe("需要你确认：rm -rf tmp");
    expect(api.sent[0]?.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "允许", callback_data: "allow:ap-1" },
          { text: "拒绝", callback_data: "deny:ap-1" },
        ],
      ],
    });

    channel.start();
    await api.push([
      {
        update_id: 9,
        callback_query: {
          id: "cb-1",
          data: "allow:ap-1",
          from: { id: 111 },
          message: { chat: { id: 111 } },
        },
      },
    ]);
    await waitFor(() => approvals.length === 1);
    expect(approvals[0]).toEqual({ id: "ap-1", decision: "allow" });
    await waitFor(() => api.answered.includes("cb-1"));
  });

  it("offers allow-for-this-chat when the card allows it and ignores presses without a chat", async () => {
    const { channel, api, approvals } = makeChannel();
    channel.handleServerEvent({
      type: "approval.request",
      approvalId: "ap-2",
      botId: "main",
      command: "git push",
      reason: "danger",
      allowChat: true,
    });
    await channel.flush();
    expect(api.sent[0]?.reply_markup).toMatchObject({
      inline_keyboard: [expect.anything(), [{ text: "此对话不再询问", callback_data: "chat:ap-2" }]],
    });
    channel.start();
    await api.push([
      { update_id: 10, callback_query: { id: "cb-0", data: "allow:ap-2" } },
      // Someone else pressing inside the chat (a group member) decides nothing.
      { update_id: 11, callback_query: { id: "cb-1", data: "deny:ap-2", from: { id: 222 }, message: { chat: { id: 111 } } } },
      { update_id: 12, callback_query: { id: "cb-2", data: "chat:ap-2", from: { id: 111 }, message: { chat: { id: 111 } } } },
    ]);
    await waitFor(() => api.answered.includes("cb-2"));
    expect(approvals).toEqual([{ id: "ap-2", decision: "allow-chat" }]);
  });

  it("sends ask_user options as buttons and resolves the pick", async () => {
    const { channel, api, asks } = makeChannel();
    channel.handleServerEvent({
      type: "ask.request",
      askId: "a1",
      botId: "main",
      question: "用哪个模型？",
      options: ["快的", "强的"],
    });
    await channel.flush();
    expect(api.sent[0]?.text).toBe("用哪个模型？");
    expect(api.sent[0]?.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: "快的", callback_data: "ask:a1:0" }],
        [{ text: "强的", callback_data: "ask:a1:1" }],
      ],
    });

    channel.start();
    await api.push([
      {
        update_id: 21,
        callback_query: {
          id: "cb-ask",
          data: "ask:a1:1",
          from: { id: 111 },
          message: { chat: { id: 111 } },
        },
      },
    ]);
    await waitFor(() => asks.length === 1);
    expect(asks[0]).toEqual({ id: "a1", answer: "强的" });
    await waitFor(() => api.answered.includes("cb-ask"));
  });

  it("ignores ask_user presses from someone else in the chat", async () => {
    const { channel, api, asks } = makeChannel();
    channel.handleServerEvent({
      type: "ask.request",
      askId: "a2",
      botId: "main",
      question: "选？",
      options: ["是", "否"],
    });
    await channel.flush();
    channel.start();
    await api.push([
      {
        update_id: 22,
        callback_query: {
          id: "cb-other",
          data: "ask:a2:0",
          from: { id: 222 },
          message: { chat: { id: 111 } },
        },
      },
    ]);
    await waitFor(() => api.answered.includes("cb-other"));
    expect(asks).toEqual([]);
  });

  it("treats a private-chat reply as a custom ask_user answer", async () => {
    const { channel, api, asks, inbound } = makeChannel();
    channel.handleServerEvent({
      type: "ask.request",
      askId: "a1",
      botId: "main",
      question: "用哪个模型？",
      options: ["快的", "强的"],
    });
    await channel.flush();
    channel.start();
    await api.push([{ update_id: 23, message: { chat: { id: 111, type: "private" }, text: "用 kimi" } }]);
    await waitFor(() => asks.length === 1);
    expect(asks[0]).toEqual({ id: "a1", answer: "用 kimi" });
    expect(inbound).toEqual([]);
  });

  it("stops polling when disabled", async () => {
    const { channel, api } = makeChannel();
    channel.start();
    await waitFor(() => api.pendingPolls === 1);
    const polls = api.calls.filter((row) => row.method === "getUpdates").length;
    await channel.update({ enabled: false });
    expect(channel.view().status).toBe("off");
    expect(channel.view().enabled).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(api.pendingPolls).toBe(0);
    expect(api.calls.filter((row) => row.method === "getUpdates").length).toBe(polls);
  });

  it("sends image attachments with sendPhoto; caption when text fits 1024 chars", async () => {
    const { channel, api, dir } = makeChannel();
    mkdirSync(join(dir, "media"), { recursive: true });
    writeFileSync(join(dir, "media", "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const short = "生成的图";
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "img1",
      message: {
        id: "img1",
        botId: "main",
        role: "assistant",
        text: short,
        origin: "job",
        createdAt: 1,
        attachments: [{ kind: "image", url: `${API_BASE}/media/pic.png`, mimeType: "image/png", name: "pic.png" }],
      },
    });
    await channel.flush();
    expect(api.sent).toEqual([]);
    expect(api.photos).toEqual([{ chat_id: "111", caption: short, hasFile: true }]);

    const long = "z".repeat(TELEGRAM_CAPTION_LIMIT + 1);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "img2",
      message: {
        id: "img2",
        botId: "main",
        role: "assistant",
        text: long,
        origin: "job",
        createdAt: 2,
        attachments: [{ kind: "image", url: `${API_BASE}/media/pic.png`, mimeType: "image/png" }],
      },
    });
    await channel.flush();
    expect(api.sent.map((row) => row.text)).toEqual([long]);
    expect(api.photos[1]).toEqual({ chat_id: "111", hasFile: true });
  });

  it("sends videos, audio and other files with the matching Bot API method", async () => {
    const { channel, api, dir } = makeChannel();
    mkdirSync(join(dir, "media"), { recursive: true });
    for (const file of ["a.mp4", "b.mp3", "c.pdf"]) writeFileSync(join(dir, "media", file), Buffer.from("x"));
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "files1",
      message: {
        id: "files1",
        botId: "main",
        role: "assistant",
        text: "做好了",
        origin: "job",
        createdAt: 1,
        attachments: [
          { kind: "video", url: `${API_BASE}/media/a.mp4`, mimeType: "video/mp4" },
          { kind: "audio", url: `${API_BASE}/media/b.mp3`, mimeType: "audio/mpeg" },
          { kind: "file", url: `${API_BASE}/media/c.pdf`, mimeType: "application/pdf", name: "报告.pdf" },
        ],
      },
    });
    await channel.flush();
    expect(api.sent).toEqual([]);
    expect(api.uploads).toEqual([
      { method: "sendVideo", field: "video", caption: "做好了" },
      { method: "sendAudio", field: "audio" },
      { method: "sendDocument", field: "document" },
    ]);
  });

  it("rejects path-traversal media urls and does not read outside media/", async () => {
    const { channel, api, dir } = makeChannel();
    writeFileSync(join(dir, "secret.bin"), Buffer.from("nope"));
    mkdirSync(join(dir, "media"), { recursive: true });
    const long = "z".repeat(TELEGRAM_CAPTION_LIMIT + 8);
    channel.handleServerEvent({
      type: "message.end",
      botId: "main",
      messageId: "img3",
      message: {
        id: "img3",
        botId: "main",
        role: "assistant",
        text: long,
        origin: "wakeup",
        createdAt: 3,
        attachments: [{ kind: "image", url: `${API_BASE}/media/../secret.bin` }],
      },
    });
    await channel.flush();
    expect(api.photos).toEqual([]);
    expect(api.sent.map((row) => row.text)).toEqual([long]);
  });

  it("handles /new /compact /stop /help from allowed chats and registers setMyCommands", async () => {
    const { channel, inbound, api, resets, compacts, aborts } = makeChannel();
    channel.start();
    await waitFor(() => api.calls.some((row) => row.method === "setMyCommands"));
    const registered = api.calls.find((row) => row.method === "setMyCommands");
    expect(registered?.body).toEqual({
      commands: [
        { command: "new", description: "开启新对话" },
        { command: "compact", description: "压缩上下文" },
        { command: "stop", description: "停止当前回复" },
        { command: "help", description: "显示帮助" },
      ],
    });

    await api.push([{ update_id: 20, message: { chat: { id: 111, type: "private" }, text: "/new" } }]);
    await waitFor(() => api.sent.some((row) => row.text === "已开启新对话"));
    expect(resets).toEqual(["main"]);
    expect(inbound).toEqual([]);

    await api.push([{ update_id: 23, message: { chat: { id: 111, type: "private" }, text: "/compact" } }]);
    await waitFor(() => api.sent.some((row) => row.text === "已压缩上下文"));
    expect(compacts).toEqual(["main"]);
    expect(inbound).toEqual([]);

    await api.push([{ update_id: 21, message: { chat: { id: 111, type: "private" }, text: "/stop@pibot_test" } }]);
    await waitFor(() => api.sent.some((row) => row.text === "已停止"));
    expect(aborts).toEqual(["main"]);
    expect(inbound).toEqual([]);

    await api.push([{ update_id: 22, message: { chat: { id: 111, type: "private" }, text: "/help" } }]);
    await waitFor(() => api.sent.some((row) => row.text === TELEGRAM_HELP_TEXT));
    expect(inbound).toEqual([]);
  });

  it("keeps polling when /compact or /new stays pending", async () => {
    const { channel, inbound, api, compacts, resets } = makeChannel({
      compactConversation: () => new Promise<InboundResult>(() => undefined),
      resetConversation: () => new Promise<InboundResult>(() => undefined),
    });
    channel.start();
    await api.push([
      { update_id: 30, message: { chat: { id: 111, type: "private" }, text: "/compact" } },
      { update_id: 31, message: { chat: { id: 111, type: "private" }, text: "还在吗" } },
    ]);
    await waitFor(() => api.sent.some((row) => row.text === "正在压缩上下文…"));
    await waitFor(() => inbound.some((row) => row.text === "还在吗"));
    expect(compacts).toEqual(["main"]);

    await api.push([
      { update_id: 32, message: { chat: { id: 111, type: "private" }, text: "/new" } },
      { update_id: 33, message: { chat: { id: 111, type: "private" }, text: "第二条" } },
    ]);
    await waitFor(() => inbound.some((row) => row.text === "第二条"));
    expect(resets).toEqual(["main"]);
  });

  it("never returns the token and keeps it in secrets.json across provider writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-tg-sec-"));
    dirs.push(dir);
    const path = join(dir, "secrets.json");
    const secrets = new FileSecretsStore(path, {});
    secrets.setTelegramToken("123:secret-token");
    secrets.setApiKey("deepseek", "test-key-deepseek");
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    expect(isRecord(parsed) && isRecord(parsed["telegram"]) && parsed["telegram"]["token"]).toBe("123:secret-token");
    expect(secrets.getTelegramToken()).toBe("123:secret-token");
    const settings = new MemorySettings();
    settings.set(TELEGRAM_SETTINGS_KEY, stored());
    const channel = createTelegramChannel({
      secrets,
      settings,
      fetchFn: async () => new Response("{}", { status: 500 }),
      dataDir: dir,
      sendInbound: async () => ({ ok: true }),
      resolveApproval: () => false,
    });
    const view = channel.view();
    expect(JSON.stringify(view)).not.toContain("secret-token");
    expect(view.configured).toBe(true);
  });
});

const decideInbound: DecideInbound = (input, state) => {
  if (!state.running) return { action: "prompt", reason: "idle" };
  if (input.kind !== "user") return { action: "follow_up", reason: "auto" };
  return { action: "steer", reason: "steer" };
};

class MemoryOwner implements OwnerRepoLike {
  private row: OwnerRecord | undefined;
  get(): OwnerRecord | undefined {
    return this.row;
  }
  create(input: {
    passwordHash: string;
    displayName: string;
    avatar?: string | null;
    preferencesJson: string;
    createdAt?: number;
  }): OwnerRecord {
    this.row = {
      userId: "owner",
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      avatar: input.avatar === undefined ? null : input.avatar,
      preferencesJson: input.preferencesJson,
      createdAt: input.createdAt ?? 1,
      totpSecret: null,
      totpLastUsedStep: null,
    };
    return this.row;
  }
  updateProfile(): OwnerRecord | undefined {
    return this.row;
  }
  setPasswordHash(): boolean {
    return this.row !== undefined;
  }
  setTotp(secret: string | null, lastUsedStep: number | null = null): boolean {
    if (this.row === undefined) return false;
    this.row = { ...this.row, totpSecret: secret, totpLastUsedStep: lastUsedStep };
    return true;
  }
  setTotpLastUsedStep(step: number): boolean {
    if (this.row === undefined || (this.row.totpLastUsedStep !== null && this.row.totpLastUsedStep >= step)) return false;
    this.row = { ...this.row, totpLastUsedStep: step };
    return true;
  }
}

class MemorySessions implements AuthSessionsRepoLike {
  private readonly rows = new Map<string, AuthSessionRecord>();
  create(input: {
    id: string;
    tokenHash: string;
    label: string;
    createdAt?: number;
    lastSeenAt?: number;
    expiresAt: number;
    ip?: string | null;
  }): AuthSessionRecord {
    const now = input.createdAt ?? 1;
    const row: AuthSessionRecord = {
      id: input.id,
      userId: "owner",
      tokenHash: input.tokenHash,
      label: input.label,
      createdAt: now,
      lastSeenAt: input.lastSeenAt ?? now,
      expiresAt: input.expiresAt,
      ip: input.ip === undefined ? null : input.ip,
    };
    this.rows.set(row.id, row);
    return row;
  }
  get(id: string): AuthSessionRecord | undefined {
    return this.rows.get(id);
  }
  getByTokenHash(tokenHash: string): AuthSessionRecord | undefined {
    return [...this.rows.values()].find((row) => row.tokenHash === tokenHash);
  }
  listLive(now: number): AuthSessionRecord[] {
    return [...this.rows.values()].filter((row) => row.expiresAt > now);
  }
  touch(id: string, lastSeenAt: number, expiresAt: number, ip?: string | null): boolean {
    const row = this.rows.get(id);
    if (row === undefined) return false;
    this.rows.set(id, { ...row, lastSeenAt, expiresAt, ip: ip !== undefined ? ip : row.ip });
    return true;
  }
  delete(id: string): boolean {
    return this.rows.delete(id);
  }
  deleteOthers(keepId: string): number {
    let count = 0;
    for (const id of [...this.rows.keys()]) {
      if (id !== keepId) {
        this.rows.delete(id);
        count += 1;
      }
    }
    return count;
  }
}

class MemoryTokens implements ApiTokensRepoLike {
  private readonly rows = new Map<string, ApiTokenRecord>();
  create(input: {
    id: string;
    tokenHash: string;
    label: string;
    prefix: string;
    createdAt?: number;
  }): ApiTokenRecord {
    const row: ApiTokenRecord = {
      id: input.id,
      userId: "owner",
      tokenHash: input.tokenHash,
      label: input.label,
      prefix: input.prefix,
      createdAt: input.createdAt ?? 1,
      lastUsedAt: null,
    };
    this.rows.set(row.id, row);
    return row;
  }
  get(id: string): ApiTokenRecord | undefined {
    return this.rows.get(id);
  }
  getByTokenHash(tokenHash: string): ApiTokenRecord | undefined {
    return [...this.rows.values()].find((row) => row.tokenHash === tokenHash);
  }
  list(): ApiTokenRecord[] {
    return [...this.rows.values()];
  }
  delete(id: string): boolean {
    return this.rows.delete(id);
  }
  touchLastUsed(): boolean {
    return true;
  }
}

class MemoryBots implements BotsRepoLike {
  private readonly rows = new Map<string, BotConfigView>();
  count(): number {
    return this.rows.size;
  }
  list(): BotConfigView[] {
    return [...this.rows.values()];
  }
  get(id: string): BotConfigView | undefined {
    return this.rows.get(id);
  }
  create(input: {
    id: string;
    name: string;
    avatar?: string | null;
    persona?: string;
    model?: string;
    busyMode?: BotConfigView["busyMode"];
    quietHours?: BotConfigView["quietHours"];
    capabilities?: Partial<BotConfigView["capabilities"]>;
    createdAt?: number;
    updatedAt?: number;
  }): BotConfigView {
    const now = input.createdAt ?? 1;
    const bot: BotConfigView = {
      id: input.id,
      name: input.name,
      avatar: input.avatar === undefined ? null : input.avatar,
      persona: input.persona ?? "",
      model: input.model ?? "deepseek/deepseek-flash",
      capabilities: { web: true, image: true, shell: true, mcp: true, memory: true, ...input.capabilities },
      busyMode: input.busyMode ?? "steer",
      quietHours: input.quietHours === undefined ? null : input.quietHours,
      createdAt: now,
      updatedAt: input.updatedAt ?? now,
    };
    this.rows.set(bot.id, bot);
    return bot;
  }
  update(): BotConfigView | undefined {
    return undefined;
  }
  delete(): boolean {
    return false;
  }
  seedDefault(now = 1, model?: string): BotConfigView | undefined {
    if (this.rows.size > 0) return undefined;
    return this.create({ id: "main", name: "管家", createdAt: now, updatedAt: now, ...(model !== undefined ? { model } : {}) });
  }
}

class MemoryUsage implements UsageRepoLike {
  add(delta: {
    date: string;
    botId: string;
    model: string;
    turns?: number;
    images?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
  }) {
    return {
      date: delta.date,
      botId: delta.botId,
      model: delta.model,
      turns: delta.turns ?? 1,
      images: delta.images ?? 0,
      inputTokens: delta.inputTokens ?? 0,
      outputTokens: delta.outputTokens ?? 0,
      cacheReadTokens: delta.cacheReadTokens ?? 0,
      cacheWriteTokens: delta.cacheWriteTokens ?? 0,
      costUsd: delta.costUsd ?? 0,
    };
  }
  listSince(): [] {
    return [];
  }
}

class RecordingSession implements BotSessionLike {
  readonly botId: string;
  readonly prompts: string[] = [];
  constructor(botId: string) {
    this.botId = botId;
  }
  get isRunning(): boolean {
    return false;
  }
  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
  }
  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async abort(): Promise<void> {}
  subscribe(): () => void {
    return () => undefined;
  }
  async dispose(): Promise<void> {}
}

class RecordingPool implements SessionPoolLike {
  readonly session = new RecordingSession("main");
  get(botId: string): BotRuntimeLike | undefined {
    return botId === "main" ? this.runtime() : undefined;
  }
  async getOrCreate(botId: string): Promise<BotRuntimeLike> {
    if (botId !== "main") throw new Error(`unknown bot ${botId}`);
    return this.runtime();
  }
  subscribe(_listener: (botId: string, event: ServerEvent) => void): () => void {
    return () => undefined;
  }
  async dispose(): Promise<void> {}
  async disposeAll(): Promise<void> {}
  private runtime(): BotRuntimeLike {
    return {
      botId: "main",
      session: this.session,
      busyState: (): BusyState => ({ running: false, activeJobs: 0, compacting: false }),
    };
  }
}

function memoryStore(): AppStoreLike {
  return {
    owner: new MemoryOwner(),
    sessions: new MemorySessions(),
    tokens: new MemoryTokens(),
    bots: new MemoryBots(),
    settings: new MemorySettings(),
    usage: new MemoryUsage(),
  };
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const line = Array.isArray(raw) ? String(raw[0]) : String(raw ?? "");
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(line);
  if (match?.[1] === undefined) throw new Error("missing cookie");
  return decodeURIComponent(match[1]);
}

describe("Telegram HTTP routes", () => {
  const servers: PibotServer[] = [];
  const databases: ReturnType<typeof openDb>[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const db of databases.splice(0)) db.close();
  });

  it("GET/PUT /channels/telegram and POST /test; inbound reaches the session", async () => {
    const api = new FakeTelegram();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-tg-http-"));
    dirs.push(dataDir);
    const store = memoryStore();
    const pool = new RecordingPool();
    const secrets = new FileSecretsStore(join(dataDir, "secrets.json"), {});
    const db = openDb(":memory:");
    databases.push(db);
    migrate(db);
    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir,
      decideInbound,
      readHistory: () => ({ messages: [], tools: [], hasMore: false }),
      store,
      inbox: new InboxRepo(db),
      secrets,
      fetchFn: api.fetch,
    });
    servers.push(server);

    const setup = await server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      payload: { password: "correcthorse", displayName: "老陈" },
    });
    expect(setup.statusCode).toBe(200);
    const cookie = cookieOf(setup);
    const csrf = (setup.json() as { csrfToken: string }).csrfToken;
    const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf };

    const empty = await server.app.inject({ method: "GET", url: `${API_BASE}/channels/telegram`, headers });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({
      enabled: false,
      configured: false,
      botId: null,
      owner: null,
      pairing: null,
    });
    expect(JSON.stringify(empty.json())).not.toContain("123:abc");

    const put = await server.app.inject({
      method: "PUT",
      url: `${API_BASE}/channels/telegram`,
      headers,
      payload: { token: "123:abc" },
    });
    expect(put.statusCode).toBe(200);
    // Connecting turns the channel on, binds the only bot, and opens pairing for the first owner.
    const connected = put.json() as TelegramChannelView;
    expect(connected).toMatchObject({
      enabled: true,
      configured: true,
      botId: "main",
      botUsername: "pibot_test",
      owner: null,
    });
    expect(JSON.stringify(connected)).not.toContain("123:abc");
    expect(secrets.getTelegramToken()).toBe("123:abc");

    await waitFor(() => api.pendingPolls === 1);
    await api.push([
      { update_id: 99, message: { chat: { id: 111, type: "private" }, text: `/start ${connected.pairing?.code ?? ""}` } },
    ]);
    await waitFor(() => api.offsets.includes(100));
    expect(api.sent.at(-1)).toEqual({ chat_id: "111", text: TELEGRAM_PAIRED_TEXT });
    await api.push([
      {
        update_id: 100,
        message: { chat: { id: 111, type: "private" }, text: "session inbound" },
      },
    ]);
    await waitFor(() => pool.session.prompts.includes("session inbound"));
    // Simulate redelivery: a crash before the next getUpdates leaves the update unconfirmed.
    await waitFor(() => api.pendingPolls === 1);
    const polls = api.offsets.length;
    await api.push([{ update_id: 100, message: { chat: { id: 111, type: "private" }, text: "session inbound" } }]);
    await waitFor(() => api.offsets.length > polls);
    expect(pool.session.prompts).toEqual(["session inbound"]);
  });
});
