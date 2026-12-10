/**
 * Telegram Bot API long-poll adapter.
 *
 * Ideas (rewritten, not copied): hermes-agent plugins/platforms/telegram,
 * openclaw extensions/telegram. No grammy / telegraf — injected fetch only.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  API_BASE,
  MAX_UPLOAD_BYTES,
  type Attachment,
  type AttachmentKind,
  type ChannelOwner,
  type ServerEvent,
  type TelegramChannelView,
  type UpdateTelegramChannelRequest,
} from "@pibot/protocol";
import {
  eventRoomId,
  TRANSCRIBE_MAX_BYTES,
  transcribeAudio,
  type TranscribeProviderConfig,
} from "@pibot/core";
import type { SettingsRepoLike } from "../contracts.js";
import { describeError, HttpError, isRecord } from "../errors.js";
import type { FileSecretsStore } from "../secrets.js";
import { transcribeEndpoint } from "../transcribe-config.js";
import { safeMediaPath } from "./media-path.js";
import { abortableSleep, isPreConnectError, timeoutSignal } from "./net.js";
import { Pairing } from "./pairing.js";
import { PhoneRelay } from "./phone-relay.js";
import { splitChannelText } from "./split-text.js";

export const TELEGRAM_SETTINGS_KEY = "telegram";
export const TELEGRAM_TEXT_LIMIT = 4096;
export const TELEGRAM_CAPTION_LIMIT = 1024;
export const TELEGRAM_HELP_TEXT = [
  "BadBot 命令：",
  "/new 开启新对话",
  "/compact 压缩上下文",
  "/stop 停止当前回复",
  "/help 显示本说明",
  "",
  "直接发文字、图片或视频即可聊天。",
].join("\n");
const TYPING_INTERVAL_MS = 4000;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
/** Attempts per Bot API call: the first try plus two retries on 429 or a refused connection. */
const CALL_ATTEMPTS = 3;
/** A flood wait longer than this fails the call instead of stalling every later message. */
const RETRY_AFTER_MAX_MS = 60_000;
const CALL_TIMEOUT_MS = 30_000;
/** Uploads and getFile downloads carry up to tens of MB. */
const MEDIA_TIMEOUT_MS = 120_000;
/** Slack on top of the long-poll timeout before a silent connection counts as dead. */
const POLL_GRACE_MS = 15_000;
/** Bot API upload method and form field per attachment kind. */
const TELEGRAM_MEDIA_METHOD: Record<AttachmentKind, { method: string; field: string }> = {
  image: { method: "sendPhoto", field: "photo" },
  video: { method: "sendVideo", field: "video" },
  audio: { method: "sendAudio", field: "audio" },
  file: { method: "sendDocument", field: "document" },
};
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};
/** The Bot API's getFile only serves files up to 20 MB. */
export const TELEGRAM_VIDEO_MAX_BYTES = 20 * 1024 * 1024;

export interface TelegramInbound {
  botId: string;
  text: string;
  channelMessageId?: string;
  attachments?: Attachment[];
}

export type InboundResult = { ok: true } | { ok: false; code: string; message: string };

export interface TelegramChannelLike {
  view(): TelegramChannelView;
  update(request: UpdateTelegramChannelRequest): Promise<TelegramChannelView>;
  start(): void;
  stop(): Promise<void>;
  handleServerEvent(event: ServerEvent): void;
}

interface ChannelLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface TelegramChannelOptions {
  secrets: FileSecretsStore;
  settings: SettingsRepoLike;
  fetchFn: typeof fetch;
  dataDir: string;
  sendInbound: (input: TelegramInbound) => Promise<InboundResult>;
  resolveApproval: (id: string, decision: ApprovalAnswer) => boolean;
  /** Answer an ask_user card (option or free text). Same private-chat rule as approvals. */
  resolveAsk?: (id: string, answer: string) => boolean;
  /** Same as POST /bots/:id/reset. */
  resetConversation?: (botId: string) => Promise<InboundResult>;
  /** Same as WS chat.compact. */
  compactConversation?: (botId: string) => Promise<InboundResult>;
  /** Same as WS chat.abort / stop. */
  abortTurn?: (botId: string) => Promise<void>;
  /** Where refused group messages are noted, so the owner can see why the bot stayed quiet. */
  log?: ChannelLog;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollTimeoutSec?: number;
}

interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** false for calls that repeat anyway (typing), so a flood wait never stacks up. */
  retry?: boolean;
  /** Check a token before it is stored. */
  token?: string;
}

interface TelegramStored {
  enabled: boolean;
  botId: string | null;
  owner: ChannelOwner | null;
  botUsername: string | null;
}

interface TelegramChat {
  id: string;
  type: string;
}

interface TelegramPhotoSize {
  fileId: string;
  width: number;
  height: number;
  fileSize?: number;
}

/** video, video_note or animation (Telegram sends GIFs as mp4). */
interface TelegramVideo {
  fileId: string;
  mimeType: string;
  fileSize?: number;
  fileName?: string;
}

interface TelegramSpeech {
  fileId: string;
  mimeType: string;
  fileSize?: number;
  fileName?: string;
}

interface TelegramMessage {
  chat: TelegramChat;
  /** "名字 (@username)" of the sender, shown on the settings page once they pair */
  senderLabel?: string;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  video?: TelegramVideo;
  voice?: TelegramSpeech;
  audio?: TelegramSpeech;
  /** Carries content pibot cannot read (voice, file, sticker, …). */
  unreadable?: boolean;
}

interface TelegramCallbackQuery {
  id: string;
  data?: string;
  chatId?: string;
  fromId?: string;
}

interface TelegramUpdate {
  updateId: number;
  message?: TelegramMessage;
  callbackQuery?: TelegramCallbackQuery;
}

const DEFAULT_STORED: TelegramStored = {
  enabled: false,
  botId: null,
  owner: null,
  botUsername: null,
};

/** Split on paragraph boundaries, then lines, then hard cuts at `limit`. */
export function splitTelegramText(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  return splitChannelText(text, limit);
}

class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
    this.name = "TelegramApiError";
  }
}

function statusError(error: unknown): string {
  if (error instanceof TelegramApiError && error.code === 401) return "Bot Token 无效，请重新填写";
  if (error instanceof TelegramApiError && error.code === 409) return "另一个程序正在用这个 Bot Token 收消息，请先停掉它";
  if (error instanceof Error && error.name === "TimeoutError") return "连接 Telegram 超时，正在重试";
  return describeError(error);
}

function retryAfterMs(json: unknown): number | undefined {
  if (!isRecord(json) || json["error_code"] !== 429 || !isRecord(json["parameters"])) return undefined;
  const seconds = json["parameters"]["retry_after"];
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && (error.name === "AbortError" || error.message === "aborted")) return true;
  return false;
}

function isStartCommand(text: string): boolean {
  return /^\/start(?:@\S+)?(?:\s|$)/.test(text);
}

export const TELEGRAM_PAIRED_TEXT = "已绑定，现在可以直接对话。";
export const TELEGRAM_PAIRING_WRONG_TEXT = "配对码不对或已过期，请在 BadBot 设置里重新获取。";
export const TELEGRAM_PAIRING_IDLE_TEXT = "请先在 BadBot 设置 → 消息渠道里点「绑定账号」。";

function senderLabel(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const name = [value["first_name"], value["last_name"]]
    .filter((part): part is string => typeof part === "string" && part.trim() !== "")
    .join(" ")
    .trim();
  const username = typeof value["username"] === "string" && value["username"] !== "" ? `@${value["username"]}` : "";
  if (name !== "" && username !== "") return `${name} (${username})`;
  return name !== "" ? name : username !== "" ? username : undefined;
}

function botCommandName(text: string): string | undefined {
  const match = /^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s|$)/.exec(text);
  const name = match?.[1];
  return name === undefined ? undefined : name.toLowerCase();
}

function chatIdOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return undefined;
}

function photoScore(photo: TelegramPhotoSize): number {
  return photo.fileSize ?? photo.width * photo.height;
}

function sniffImageMime(data: Buffer): string | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function parsePhotoSizes(value: unknown): TelegramPhotoSize[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const photos: TelegramPhotoSize[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const fileId = item["file_id"];
    const width = item["width"];
    const height = item["height"];
    if (typeof fileId !== "string" || fileId === "") continue;
    if (typeof width !== "number" || typeof height !== "number") continue;
    const photo: TelegramPhotoSize = { fileId, width, height };
    const fileSize = item["file_size"];
    if (typeof fileSize === "number" && Number.isFinite(fileSize)) photo.fileSize = fileSize;
    photos.push(photo);
  }
  return photos.length > 0 ? photos : undefined;
}

function parseVideo(value: unknown): TelegramVideo | undefined {
  if (!isRecord(value)) return undefined;
  const fileId = value["file_id"];
  if (typeof fileId !== "string" || fileId === "") return undefined;
  const mimeType = value["mime_type"];
  const video: TelegramVideo = {
    fileId,
    mimeType: typeof mimeType === "string" && MIME_EXT[mimeType] !== undefined ? mimeType : "video/mp4",
  };
  const fileSize = value["file_size"];
  if (typeof fileSize === "number" && Number.isFinite(fileSize)) video.fileSize = fileSize;
  const fileName = value["file_name"];
  if (typeof fileName === "string" && fileName !== "") video.fileName = fileName;
  return video;
}

function parseSpeech(value: unknown, defaultMimeType: string, defaultFileName: string): TelegramSpeech | undefined {
  if (!isRecord(value)) return undefined;
  const fileId = value["file_id"];
  if (typeof fileId !== "string" || fileId === "") return undefined;
  const mimeType = typeof value["mime_type"] === "string" && value["mime_type"].trim() !== ""
    ? value["mime_type"].trim().toLowerCase()
    : defaultMimeType;
  const speech: TelegramSpeech = { fileId, mimeType };
  const fileSize = value["file_size"];
  if (typeof fileSize === "number" && Number.isFinite(fileSize)) speech.fileSize = fileSize;
  const fileName = value["file_name"];
  if (typeof fileName === "string" && fileName !== "") speech.fileName = fileName;
  else speech.fileName = defaultFileName;
  return speech;
}

const UNREADABLE_KEYS = [
  "voice",
  "audio",
  "video",
  "video_note",
  "animation",
  "sticker",
  "document",
  "contact",
  "location",
  "venue",
  "poll",
] as const;

export const TELEGRAM_UNREADABLE_TEXT = "我现在只能读文字、图片、视频和语音，文件还看不了。";
export const TELEGRAM_VIDEO_TOO_LARGE_TEXT = "视频超过 20 MB，我收不到；剪短一点或压缩后再发吧。";
export const TELEGRAM_VIDEO_FAILED_TEXT = "视频没收到，再发一次试试。";
export const TELEGRAM_VOICE_UNCONFIGURED_TEXT = "收到语音，但还没有配置语音转文字，发文字吧";
export const TELEGRAM_VOICE_FAILED_TEXT = "语音没听清，再发一次试试。";
export const TELEGRAM_VOICE_TOO_LARGE_TEXT = "语音超过 20 MB，我收不到；压缩后再发吧。";

function parseMessage(value: unknown): TelegramMessage | undefined {
  if (!isRecord(value)) return undefined;
  const chatRaw = value["chat"];
  if (!isRecord(chatRaw)) return undefined;
  const id = chatIdOf(chatRaw["id"]);
  const type = chatRaw["type"];
  if (id === undefined || typeof type !== "string") return undefined;
  const message: TelegramMessage = { chat: { id, type } };
  const label = senderLabel(value["from"]) ?? senderLabel(chatRaw);
  if (label !== undefined) message.senderLabel = label;
  if (typeof value["text"] === "string") message.text = value["text"];
  if (typeof value["caption"] === "string") message.caption = value["caption"];
  const photo = parsePhotoSizes(value["photo"]);
  if (photo !== undefined) message.photo = photo;
  const video = parseVideo(value["video"] ?? value["video_note"] ?? value["animation"]);
  if (video !== undefined) message.video = video;
  const voice = parseSpeech(value["voice"], "audio/ogg", "voice.ogg");
  if (voice !== undefined) message.voice = voice;
  const audio = parseSpeech(value["audio"], "audio/mpeg", "audio.mp3");
  if (audio !== undefined) message.audio = audio;
  // An animation also carries a "document" copy; once the video is read nothing is left unread.
  if (video === undefined && voice === undefined && audio === undefined && UNREADABLE_KEYS.some((key) => value[key] !== undefined)) {
    message.unreadable = true;
  }
  return message;
}

function parseCallback(value: unknown): TelegramCallbackQuery | undefined {
  if (!isRecord(value)) return undefined;
  const id = value["id"];
  if (typeof id !== "string" || id === "") return undefined;
  const query: TelegramCallbackQuery = { id };
  if (typeof value["data"] === "string") query.data = value["data"];
  const message = value["message"];
  if (isRecord(message) && isRecord(message["chat"])) {
    const chatId = chatIdOf(message["chat"]["id"]);
    if (chatId !== undefined) query.chatId = chatId;
  }
  const from = value["from"];
  if (isRecord(from)) {
    const fromId = chatIdOf(from["id"]);
    if (fromId !== undefined) query.fromId = fromId;
  }
  return query;
}

function parseUpdate(value: unknown): TelegramUpdate | undefined {
  if (!isRecord(value)) return undefined;
  const updateId = value["update_id"];
  if (typeof updateId !== "number" || !Number.isFinite(updateId)) return undefined;
  const update: TelegramUpdate = { updateId: Math.trunc(updateId) };
  const message = parseMessage(value["message"]);
  if (message !== undefined) update.message = message;
  const callback = parseCallback(value["callback_query"]);
  if (callback !== undefined) update.callbackQuery = callback;
  return update;
}

export function storedOwner(value: unknown): ChannelOwner | null {
  if (!isRecord(value) || typeof value["id"] !== "string" || value["id"] === "") return null;
  const label = value["label"];
  return { id: value["id"], label: typeof label === "string" && label !== "" ? label : null };
}

function asStored(value: unknown): TelegramStored {
  if (!isRecord(value)) return { ...DEFAULT_STORED };
  const botIdRaw = value["botId"];
  const botId = typeof botIdRaw === "string" && botIdRaw !== "" ? botIdRaw : null;
  const usernameRaw = value["botUsername"];
  // Before owners, settings kept an allowlist: its first private chat (positive id) becomes the owner.
  const legacy = Array.isArray(value["allowedChatIds"])
    ? value["allowedChatIds"].find((id): id is string => typeof id === "string" && /^\d+$/.test(id.trim()))
    : undefined;
  return {
    enabled: value["enabled"] === true,
    botId,
    owner: storedOwner(value["owner"]) ?? (legacy !== undefined ? { id: legacy.trim(), label: null } : null),
    botUsername: typeof usernameRaw === "string" && usernameRaw !== "" ? usernameRaw : null,
  };
}

type ApprovalAnswer = "allow" | "allow-chat" | "deny";

/** Button data: `allow:<id>`, `chat:<id>` (allow and stop asking in this chat), `deny:<id>`. */
const CALLBACK_DECISIONS: ReadonlyArray<[string, ApprovalAnswer]> = [
  ["allow:", "allow"],
  ["chat:", "allow-chat"],
  ["deny:", "deny"],
];

function parseApprovalCallback(data: string): { id: string; decision: ApprovalAnswer } | undefined {
  for (const [prefix, decision] of CALLBACK_DECISIONS) {
    if (!data.startsWith(prefix)) continue;
    const id = data.slice(prefix.length);
    return id !== "" ? { id, decision } : undefined;
  }
  return undefined;
}

const ASK_CALLBACK_PREFIX = "ask:";
const TELEGRAM_CALLBACK_MAX_BYTES = 64;
const TELEGRAM_BUTTON_TEXT_MAX = 64;

function parseAskCallback(data: string): { token: string; index: number } | undefined {
  if (!data.startsWith(ASK_CALLBACK_PREFIX)) return undefined;
  const rest = data.slice(ASK_CALLBACK_PREFIX.length);
  const split = rest.lastIndexOf(":");
  if (split <= 0) return undefined;
  const token = rest.slice(0, split);
  const index = Number(rest.slice(split + 1));
  if (token === "" || !Number.isInteger(index) || index < 0 || index > 3) return undefined;
  return { token, index };
}

function askCallbackData(token: string, index: number): string {
  return `${ASK_CALLBACK_PREFIX}${token}:${String(index)}`;
}

function clipTelegramButton(text: string): string {
  return text.length <= TELEGRAM_BUTTON_TEXT_MAX ? text : `${text.slice(0, TELEGRAM_BUTTON_TEXT_MAX - 1)}…`;
}

function mediaFileName(mimeType: string): string {
  return `${randomUUID()}${MIME_EXT[mimeType] ?? ".jpg"}`;
}

export class TelegramChannel implements TelegramChannelLike {
  private readonly secrets: FileSecretsStore;
  private readonly settings: SettingsRepoLike;
  private readonly fetchFn: typeof fetch;
  private readonly dataDir: string;
  private readonly sendInbound: (input: TelegramInbound) => Promise<InboundResult>;
  private readonly resolveApproval: (id: string, decision: ApprovalAnswer) => boolean;
  private readonly resolveAsk: (id: string, answer: string) => boolean;
  private readonly resetConversation: ((botId: string) => Promise<InboundResult>) | undefined;
  private readonly compactConversation: ((botId: string) => Promise<InboundResult>) | undefined;
  private readonly abortTurn: ((botId: string) => Promise<void>) | undefined;
  private readonly log: ChannelLog | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly pollTimeoutSec: number;

  private abort = new AbortController();
  private loop: Promise<void> | undefined;
  private stopped = true;
  private runtimeStatus: TelegramChannelView["status"] = "off";
  private runtimeError: string | undefined;
  private outboundError: string | undefined;
  private typingTimer: ReturnType<typeof setInterval> | undefined;
  private readonly relay: PhoneRelay;
  private readonly askByToken = new Map<string, { askId: string; options: string[] }>();
  private readonly pairing: Pairing;
  private readonly tokenByAskId = new Map<string, string>();

  constructor(options: TelegramChannelOptions) {
    this.secrets = options.secrets;
    this.settings = options.settings;
    this.fetchFn = options.fetchFn;
    this.dataDir = options.dataDir;
    this.sendInbound = options.sendInbound;
    this.resolveApproval = options.resolveApproval;
    this.resolveAsk = options.resolveAsk ?? (() => false);
    this.resetConversation = options.resetConversation;
    this.compactConversation = options.compactConversation;
    this.abortTurn = options.abortTurn;
    this.log = options.log;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
    this.pollTimeoutSec = options.pollTimeoutSec ?? 30;
    this.pairing = new Pairing(this.now);
    this.relay = new PhoneRelay({
      binding: () => {
        const stored = this.readStored();
        return { enabled: stored.enabled, botId: stored.botId };
      },
      targets: () => this.targets(),
      sendReply: (chatIds, text, attachments) => this.sendOutbound(chatIds, text, attachments),
      sendApproval: (chatIds, event) =>
        this.sendApproval(chatIds, event.approvalId, event.command, event.allowChat === true),
      sendAsk: (chatIds, event) => {
        const token = this.rememberAsk(event.askId, event.options);
        return this.sendAsk(chatIds, token, event.question, event.options);
      },
      outboundError: () => this.outboundError,
      setOutboundError: (message) => {
        this.outboundError = message;
      },
      log: this.log,
    });
  }

  view(): TelegramChannelView {
    const stored = this.readStored();
    const error = this.runtimeError ?? this.outboundError;
    const view: TelegramChannelView = {
      enabled: stored.enabled,
      configured: this.secrets.getTelegramToken() !== undefined,
      botId: stored.botId,
      botUsername: stored.botUsername,
      owner: stored.owner,
      pairing: this.pairing.view(),
      status: this.outboundError !== undefined ? "error" : this.runtimeStatus,
    };
    if (error !== undefined) view.error = error;
    return view;
  }

  async update(request: UpdateTelegramChannelRequest): Promise<TelegramChannelView> {
    const token = request.token?.trim();
    // Check a new token before touching the running poll, so a typo keeps the old connection.
    const username = token !== undefined && token !== "" ? await this.checkToken(token) : undefined;
    // Finish the old poll before changing its credentials.
    await this.stop();
    const stored = this.readStored();
    if (request.enabled !== undefined) stored.enabled = request.enabled;
    if (request.botId !== undefined) stored.botId = request.botId;
    if (token !== undefined) {
      this.secrets.setTelegramToken(token === "" ? null : token);
      stored.botUsername = username ?? null;
      stored.enabled = token !== "";
      if (token === "") this.pairing.cancel();
      else if (stored.owner === null) this.pairing.start();
    }
    if (request.pairing === "start") this.pairing.start();
    if (request.pairing === "cancel") this.pairing.cancel();
    this.writeStored(stored);
    this.start();
    return this.view();
  }

  private async checkToken(token: string): Promise<string | null> {
    try {
      const result = await this.call("getMe", undefined, { token });
      return isRecord(result) && typeof result["username"] === "string" ? result["username"] : null;
    } catch (error) {
      const reason = statusError(error);
      throw new HttpError(400, "validation", reason, { token: reason });
    }
  }

  start(): void {
    if (this.loop !== undefined) return;
    const stored = this.readStored();
    if (!stored.enabled) {
      this.runtimeStatus = "off";
      this.runtimeError = undefined;
      return;
    }
    if (this.secrets.getTelegramToken() === undefined) {
      this.runtimeStatus = "error";
      this.runtimeError = "未配置 Telegram Bot Token";
      return;
    }
    this.stopped = false;
    this.abort = new AbortController();
    this.runtimeStatus = "connecting";
    this.runtimeError = undefined;
    this.loop = this.pollLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    this.stopTyping();
    const running = this.loop;
    this.loop = undefined;
    if (running !== undefined) {
      try {
        await running;
      } catch {
        // poll loop swallows its own errors
      }
    }
    this.runtimeStatus = "off";
    this.runtimeError = undefined;
    this.outboundError = undefined;
  }

  handleServerEvent(event: ServerEvent): void {
    if (event.type === "ask.resolved") {
      this.forgetAsk(event.askId);
      return;
    }
    if (event.type === "turn.state") {
      if (eventRoomId(event) === undefined) {
        const stored = this.readStored();
        if (stored.enabled && stored.botId !== null && event.botId === stored.botId) {
          if (event.state === "running") this.startTyping(this.targets());
          else this.stopTyping();
        }
      }
      this.relay.handleServerEvent(event);
      return;
    }
    this.relay.handleServerEvent(event);
  }

  /** Drain outbound side-effects. Tests await this after handleServerEvent. */
  async flush(): Promise<void> {
    await this.relay.flush();
  }

  /** The owner paired from a private chat, so nothing goes to a group. */
  private targets(): string[] {
    const owner = this.readStored().owner;
    return owner === null ? [] : [owner.id];
  }

  private readStored(): TelegramStored {
    try {
      return asStored(this.settings.get(TELEGRAM_SETTINGS_KEY));
    } catch {
      return { ...DEFAULT_STORED };
    }
  }

  private writeStored(stored: TelegramStored): void {
    try {
      this.settings.set(TELEGRAM_SETTINGS_KEY, stored);
    } catch {
      // settings store may already be closed during shutdown
    }
  }

  private async refreshUsername(): Promise<string | null> {
    const result = await this.call("getMe");
    const username = isRecord(result) && typeof result["username"] === "string" ? result["username"] : null;
    const stored = this.readStored();
    stored.botUsername = username;
    this.writeStored(stored);
    return username;
  }

  /**
   * The cursor lives in memory only. Each start asks Telegram for its unconfirmed updates: after a
   * week without updates Telegram restarts update IDs at a random value, and a stored high-water
   * mark above it would confirm (drop) every new message. Replays after a crash are deduplicated
   * by the durable channel receipts. Idea from hermes-agent telegram/update_admission.py.
   */
  private async pollLoop(): Promise<void> {
    let backoff = BACKOFF_START_MS;
    let offset = 0;
    let prepared = false;
    while (!this.stopped) {
      const signal = this.abort.signal;
      try {
        if (!prepared) {
          await this.prepareSession(signal);
          prepared = true;
        }
        if (this.readStored().botUsername === null) {
          await this.refreshUsername();
        }
        const raw = await this.call(
          "getUpdates",
          {
            ...(offset > 0 ? { offset } : {}),
            timeout: this.pollTimeoutSec,
            allowed_updates: ["message", "callback_query"],
          },
          { signal, timeoutMs: this.pollTimeoutSec * 1000 + POLL_GRACE_MS },
        );
        if (this.stopped) break;
        this.runtimeStatus = "connected";
        this.runtimeError = undefined;
        backoff = BACKOFF_START_MS;
        const updates = Array.isArray(raw) ? raw.map(parseUpdate).filter((u): u is TelegramUpdate => u !== undefined) : [];
        for (const update of updates) {
          if (update.updateId >= offset) offset = update.updateId + 1;
          try {
            await this.processUpdate(update);
          } catch (error) {
            // Never retry an update that throws: it would come back on every poll and block all
            // later messages (an expired button press, a chat that blocked the bot).
            this.log?.warn({ updateId: update.updateId, err: describeError(error) }, "telegram update skipped after an error");
          }
        }
      } catch (error) {
        if (this.stopped || isAbortError(error) || signal.aborted) break;
        // 409: a webhook was set again, or another poller holds the token. Clear the webhook again.
        if (error instanceof TelegramApiError && error.code === 409) prepared = false;
        this.runtimeStatus = "error";
        this.runtimeError = statusError(error);
        await this.sleep(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  private async prepareSession(signal: AbortSignal): Promise<void> {
    // A webhook left on this token (an old deploy, another framework) makes getUpdates fail with 409.
    await this.call("deleteWebhook", { drop_pending_updates: false }, { signal });
    try {
      await this.registerBotCommands(signal);
    } catch (error) {
      if (signal.aborted) throw error;
      // The command menu is a nicety; it must never keep the bot from receiving messages.
      this.log?.warn({ err: describeError(error) }, "telegram setMyCommands failed");
    }
  }

  private async processUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callbackQuery !== undefined) {
      await this.handleCallback(update.callbackQuery);
      return;
    }
    if (update.message !== undefined) {
      await this.handleMessage(update.message, update.updateId);
    }
  }

  private async handleMessage(message: TelegramMessage, updateId: number): Promise<void> {
    const chatId = message.chat.id;
    // Anyone in a group would speak as the owner and read the owner's chat: direct chats only.
    if (message.chat.type !== "private") {
      this.log?.warn({ chatId, chatType: message.chat.type }, "telegram message refused: only private chats reach the bot");
      return;
    }
    const stored = this.readStored();
    const isOwner = stored.owner?.id === chatId;
    // The owner's own chat may redeem a code too (pairing again from the same account).
    const pairing = this.pairing.redeem(message.text ?? "", isOwner);
    if (pairing === "paired") {
      stored.owner = { id: chatId, label: message.senderLabel ?? null };
      this.writeStored(stored);
      await this.sendMessage(chatId, TELEGRAM_PAIRED_TEXT);
      return;
    }
    if (!isOwner) {
      if (pairing === "wrong") await this.sendMessage(chatId, TELEGRAM_PAIRING_WRONG_TEXT);
      else if (isStartCommand(message.text ?? "")) await this.sendMessage(chatId, TELEGRAM_PAIRING_IDLE_TEXT);
      return;
    }
    const botId = stored.botId;
    if (botId === null) return;
    let text = message.text ?? message.caption ?? "";
    const command = botCommandName(text);
    if (command !== undefined && (await this.handleAllowedCommand(chatId, botId, command))) return;
    const speech = message.voice ?? message.audio;
    if (speech !== undefined) {
      const transcript = await this.transcribeSpeech(speech);
      if (transcript === "unconfigured") {
        await this.sendMessage(chatId, TELEGRAM_VOICE_UNCONFIGURED_TEXT);
        return;
      }
      if (transcript === "too_large") {
        await this.sendMessage(chatId, TELEGRAM_VOICE_TOO_LARGE_TEXT);
        return;
      }
      if (transcript === undefined || transcript === "") {
        await this.sendMessage(chatId, TELEGRAM_VOICE_FAILED_TEXT);
        return;
      }
      text = `[语音] ${transcript}`;
    }
    const video = message.video !== undefined ? await this.downloadVideo(message.video) : undefined;
    if (video === "too_large") {
      await this.sendMessage(chatId, TELEGRAM_VIDEO_TOO_LARGE_TEXT);
      if (text === "") return;
    }
    const attachments = typeof video === "object" ? [video] : await this.downloadPhotos(message);
    if (
      text !== "" &&
      (attachments === undefined || attachments.length === 0) &&
      this.answerPendingAsk(text)
    ) {
      return;
    }
    if (text === "" && (attachments === undefined || attachments.length === 0)) {
      if (message.video !== undefined) {
        await this.sendMessage(chatId, TELEGRAM_VIDEO_FAILED_TEXT);
      } else if (message.unreadable === true || message.photo !== undefined) {
        await this.sendMessage(chatId, TELEGRAM_UNREADABLE_TEXT);
      }
      return;
    }
    // The token prefix is Telegram's bot account ID and survives token rotation. Never persist
    // the token itself. A lost getUpdates acknowledgement reuses the same update ID.
    const accountId = this.secrets.getTelegramToken()?.split(":")[0] ?? "";
    const channelMessageId = `telegram:${createHash("sha256").update(JSON.stringify([accountId, updateId])).digest("hex")}`;
    const inbound: TelegramInbound = { botId, text, channelMessageId };
    if (attachments !== undefined && attachments.length > 0) inbound.attachments = attachments;
    const result = await this.sendInbound(inbound);
    if (result.ok) {
      this.relay.markInbound(botId);
    } else {
      const notice = result.message;
      this.relay.enqueue("inbound.failed", () => this.sendMessage(chatId, notice));
    }
  }

  private speechConfig(): TranscribeProviderConfig | undefined {
    return transcribeEndpoint(this.settings, this.secrets);
  }

  private async transcribeSpeech(speech: TelegramSpeech): Promise<string | "unconfigured" | "too_large" | undefined> {
    if (speech.fileSize !== undefined && speech.fileSize > TELEGRAM_VIDEO_MAX_BYTES) return "too_large";
    const fake = process.env["PIBOT_FAKE_MODEL"] === "1";
    if (!fake && this.speechConfig() === undefined) return "unconfigured";
    const buffer = await this.downloadFile(speech.fileId, TELEGRAM_VIDEO_MAX_BYTES);
    if (buffer === "too_large") return "too_large";
    if (!Buffer.isBuffer(buffer)) return undefined;
    if (buffer.length > TRANSCRIBE_MAX_BYTES) return "too_large";
    try {
      const segments = await transcribeAudio(
        {
          fetch: this.fetchFn,
          getConfig: () => this.speechConfig(),
          fake,
        },
        buffer,
        undefined,
        { mimeType: speech.mimeType, ...(speech.fileName !== undefined ? { filename: speech.fileName } : {}) },
      );
      return segments.map((segment) => segment.text).join(" ").trim();
    } catch {
      return undefined;
    }
  }

  private async handleCallback(query: TelegramCallbackQuery): Promise<void> {
    const stored = this.readStored();
    const data = query.data;
    const allowed =
      query.chatId !== undefined && query.fromId === query.chatId && stored.owner?.id === query.chatId;
    let answer = "已处理";
    const askParsed = data !== undefined ? parseAskCallback(data) : undefined;
    if (askParsed !== undefined) {
      const pending = this.askByToken.get(askParsed.token);
      const option = pending?.options[askParsed.index];
      if (allowed && pending !== undefined && option !== undefined && this.resolveAsk(pending.askId, option)) {
        answer = `已选择：${clipTelegramButton(option)}`;
      } else {
        answer = "这条选择已处理";
      }
    } else {
      const parsed = data !== undefined ? parseApprovalCallback(data) : undefined;
      if (parsed !== undefined) {
        // Only a private chat that is still allowed decides: there the presser is the chat itself,
        // so no other member of a group can approve.
        if (allowed && this.resolveApproval(parsed.id, parsed.decision)) {
          answer =
            parsed.decision === "deny" ? "已拒绝" : parsed.decision === "allow" ? "已允许" : "已允许，此对话不再询问";
        } else {
          answer = "这条确认已处理";
        }
      }
    }
    await this.call("answerCallbackQuery", { callback_query_id: query.id, text: answer });
  }

  private async downloadPhotos(message: TelegramMessage): Promise<Attachment[] | undefined> {
    const photos = message.photo;
    if (photos === undefined || photos.length === 0) return undefined;
    let best = photos[0];
    if (best === undefined) return undefined;
    for (const photo of photos) {
      if (photoScore(photo) > photoScore(best)) best = photo;
    }
    const buffer = await this.downloadFile(best.fileId, MAX_UPLOAD_BYTES);
    if (!Buffer.isBuffer(buffer)) return undefined;
    const mimeType = sniffImageMime(buffer) ?? "image/jpeg";
    if (!IMAGE_MIMES.has(mimeType)) return undefined;
    const name = this.saveMedia(mimeType, buffer);
    return [{ kind: "image", url: `${API_BASE}/media/${name}`, name, mimeType }];
  }

  /** Saved like an upload so the bot can hand its URL to watch_video. */
  private async downloadVideo(video: TelegramVideo): Promise<Attachment | "too_large" | undefined> {
    if (video.fileSize !== undefined && video.fileSize > TELEGRAM_VIDEO_MAX_BYTES) return "too_large";
    const buffer = await this.downloadFile(video.fileId, TELEGRAM_VIDEO_MAX_BYTES);
    if (!Buffer.isBuffer(buffer)) return buffer;
    const name = this.saveMedia(video.mimeType, buffer);
    return {
      kind: "video",
      url: `${API_BASE}/media/${name}`,
      name: video.fileName ?? name,
      mimeType: video.mimeType,
    };
  }

  private async downloadFile(fileId: string, maxBytes: number): Promise<Buffer | "too_large" | undefined> {
    try {
      const file = await this.call("getFile", { file_id: fileId });
      if (!isRecord(file)) return undefined;
      const filePath = file["file_path"];
      const fileSize = file["file_size"];
      if (typeof filePath !== "string" || filePath === "") return undefined;
      if (typeof fileSize === "number" && fileSize > maxBytes) return "too_large";
      const token = this.secrets.getTelegramToken();
      if (token === undefined) return undefined;
      const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
      const response = await this.fetchFn(url, { signal: timeoutSignal(MEDIA_TIMEOUT_MS) });
      if (!response.ok) return undefined;
      const buffer = Buffer.from(await response.arrayBuffer());
      return buffer.length > maxBytes ? "too_large" : buffer;
    } catch {
      // getFile refuses files over its limit with an error, too.
      return undefined;
    }
  }

  private saveMedia(mimeType: string, buffer: Buffer): string {
    const name = mediaFileName(mimeType);
    const dir = join(this.dataDir, "media");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), buffer);
    return name;
  }

  private rememberAsk(askId: string, options: string[]): string {
    const existing = this.tokenByAskId.get(askId);
    if (existing !== undefined) {
      this.askByToken.set(existing, { askId, options });
      return existing;
    }
    const direct = askCallbackData(askId, 0);
    const token =
      Buffer.byteLength(direct, "utf8") <= TELEGRAM_CALLBACK_MAX_BYTES
        ? askId
        : randomUUID().replace(/-/g, "").slice(0, 16);
    this.askByToken.set(token, { askId, options });
    this.tokenByAskId.set(askId, token);
    return token;
  }

  private forgetAsk(askId: string): void {
    const token = this.tokenByAskId.get(askId);
    this.tokenByAskId.delete(askId);
    if (token !== undefined) this.askByToken.delete(token);
  }

  /** Private-chat free text answers the oldest open card. */
  private answerPendingAsk(text: string): boolean {
    for (const pending of this.askByToken.values()) {
      if (this.resolveAsk(pending.askId, text)) return true;
    }
    return false;
  }

  private async sendAsk(chatIds: string[], token: string, question: string, options: string[]): Promise<void> {
    const buttons = options.map((option, index) => [
      { text: clipTelegramButton(option), callback_data: askCallbackData(token, index) },
    ]);
    const replyMarkup = { inline_keyboard: buttons };
    for (const chatId of chatIds) {
      await this.sendMessage(chatId, question, replyMarkup);
    }
  }

  private async sendApproval(chatIds: string[], approvalId: string, command: string, allowChat: boolean): Promise<void> {
    const clipped = command.length > 3500 ? `${command.slice(0, 3499)}…` : command;
    const text = `需要你确认：${clipped}`;
    const buttons = [
      [
        { text: "允许", callback_data: `allow:${approvalId}` },
        { text: "拒绝", callback_data: `deny:${approvalId}` },
      ],
    ];
    if (allowChat) buttons.push([{ text: "此对话不再询问", callback_data: `chat:${approvalId}` }]);
    const replyMarkup = { inline_keyboard: buttons };
    for (const chatId of chatIds) {
      await this.sendMessage(chatId, text, replyMarkup);
    }
  }

  private async handleAllowedCommand(chatId: string, botId: string, command: string): Promise<boolean> {
    if (command === "help") {
      await this.sendMessage(chatId, TELEGRAM_HELP_TEXT);
      return true;
    }
    if (command === "stop") {
      if (this.abortTurn !== undefined) await this.abortTurn(botId);
      await this.sendMessage(chatId, "已停止");
      return true;
    }
    if (command === "new") {
      if (this.resetConversation === undefined) {
        await this.sendMessage(chatId, "无法开启新对话");
        return true;
      }
      // Run off pollLoop so an active/waiting turn never deadlocks incoming updates.
      this.runBackgroundCommand(chatId, botId, command, this.resetConversation(botId), "已开启新对话", "无法开启新对话");
      return true;
    }
    if (command === "compact") {
      if (this.compactConversation === undefined) {
        await this.sendMessage(chatId, "无法压缩上下文");
        return true;
      }
      // Compaction can take tens of seconds; say so before running it off pollLoop.
      await this.sendMessage(chatId, "正在压缩上下文…");
      this.runBackgroundCommand(chatId, botId, command, this.compactConversation(botId), "已压缩上下文", "无法压缩上下文");
      return true;
    }
    return false;
  }

  private runBackgroundCommand(
    chatId: string,
    botId: string,
    command: string,
    task: Promise<InboundResult>,
    okText: string,
    failPrefix: string,
  ): void {
    void task
      .then(
        (result) => this.sendMessage(chatId, result.ok ? okText : result.message),
        (error: unknown) => {
          const err = describeError(error);
          this.log?.warn({ chatId, botId, command, err }, "telegram command failed");
          return this.sendMessage(chatId, `${failPrefix}：${err}`);
        },
      )
      .catch((error: unknown) => {
        this.log?.warn({ chatId, botId, command, err: describeError(error) }, "telegram command reply failed");
      });
  }

  private async registerBotCommands(signal: AbortSignal): Promise<void> {
    await this.call(
      "setMyCommands",
      {
        commands: [
          { command: "new", description: "开启新对话" },
          { command: "compact", description: "压缩上下文" },
          { command: "stop", description: "停止当前回复" },
          { command: "help", description: "显示帮助" },
        ],
      },
      { signal },
    );
  }

  /** Each chat and each media item fails alone; a caption whose media failed is sent as text. */
  private async sendOutbound(chatIds: string[], text: string, attachments: Attachment[] | undefined): Promise<void> {
    const media = attachments ?? [];
    const caption = media.length > 0 && text !== "" && text.length <= TELEGRAM_CAPTION_LIMIT ? text : undefined;
    let firstError: unknown;
    for (const chatId of chatIds) {
      try {
        if (caption === undefined) await this.sendText(chatId, text);
        for (const [index, item] of media.entries()) {
          const itemCaption = index === 0 ? caption : undefined;
          try {
            await this.sendMedia(chatId, item, itemCaption);
          } catch (error) {
            this.log?.warn({ chatId, kind: item.kind, err: describeError(error) }, "telegram media send failed");
            if (itemCaption !== undefined) await this.sendText(chatId, itemCaption);
          }
        }
      } catch (error) {
        this.log?.warn({ chatId, err: describeError(error) }, "telegram reply send failed");
        if (firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async sendText(chatId: string, text: string): Promise<void> {
    for (const chunk of splitTelegramText(text)) {
      await this.sendMessage(chatId, chunk);
    }
  }

  private startTyping(chatIds: string[]): void {
    this.stopTyping();
    if (chatIds.length === 0) return;
    const tick = (): void => {
      for (const chatId of chatIds) {
        void this.call("sendChatAction", { chat_id: chatId, action: "typing" }, { retry: false }).catch(() => undefined);
      }
    };
    tick();
    this.typingTimer = setInterval(tick, TYPING_INTERVAL_MS);
  }

  private stopTyping(): void {
    if (this.typingTimer !== undefined) {
      clearInterval(this.typingTimer);
      this.typingTimer = undefined;
    }
  }

  private async sendMessage(
    chatId: string,
    text: string,
    replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> },
  ): Promise<void> {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (replyMarkup !== undefined) body["reply_markup"] = replyMarkup;
    await this.call("sendMessage", body);
  }

  private async sendMedia(chatId: string, attachment: Attachment, caption?: string): Promise<void> {
    const full = safeMediaPath(this.dataDir, attachment.url);
    if (full === undefined) throw new Error(`not a media file: ${attachment.url}`);
    const bytes = readFileSync(full);
    const form = new FormData();
    form.append("chat_id", chatId);
    const { method, field } = TELEGRAM_MEDIA_METHOD[attachment.kind];
    const mimeType = attachment.mimeType ?? (attachment.kind === "image" ? "image/jpeg" : "application/octet-stream");
    const filename = full.replace(/^.*[/\\]/, "") || "file";
    form.append(field, new Blob([new Uint8Array(bytes)], { type: mimeType }), attachment.name ?? filename);
    if (caption !== undefined && caption !== "") form.append("caption", caption);
    await this.request(method, { method: "POST", body: form }, { timeoutMs: MEDIA_TIMEOUT_MS });
  }

  private async call(method: string, body?: Record<string, unknown>, options: CallOptions = {}): Promise<unknown> {
    const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    return this.request(method, init, options);
  }

  /**
   * One Bot API call. Retries only what Telegram cannot have delivered: a 429 (after its
   * retry_after) and a connection that was never made. Never a timeout or a 5xx, which may
   * follow a message the chat already shows.
   */
  private async request(method: string, init: RequestInit, options: CallOptions): Promise<unknown> {
    const token = options.token ?? this.secrets.getTelegramToken();
    if (token === undefined) throw new Error("未配置 Telegram Bot Token");
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const attempts = options.retry === false ? 1 : CALL_ATTEMPTS;
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          ...init,
          signal: timeoutSignal(options.timeoutMs ?? CALL_TIMEOUT_MS, options.signal),
        });
      } catch (error) {
        if (attempt >= attempts || options.signal?.aborted === true || !isPreConnectError(error)) throw error;
        await this.sleep(BACKOFF_START_MS * attempt, options.signal);
        continue;
      }
      const json: unknown = await response.json().catch(() => undefined);
      if (response.ok && isRecord(json) && json["ok"] === true) return json["result"];
      const wait = retryAfterMs(json);
      if (wait !== undefined && wait <= RETRY_AFTER_MAX_MS && attempt < attempts) {
        await this.sleep(wait, options.signal);
        continue;
      }
      const description =
        isRecord(json) && typeof json["description"] === "string" ? json["description"] : `HTTP ${response.status}`;
      const code = isRecord(json) && typeof json["error_code"] === "number" ? json["error_code"] : response.status;
      throw new TelegramApiError(description, code);
    }
  }
}

export function createTelegramChannel(options: TelegramChannelOptions): TelegramChannel {
  return new TelegramChannel(options);
}
