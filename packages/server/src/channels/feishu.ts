/**
 * Feishu / Lark long-connection adapter.
 *
 * Ideas (rewritten, not copied): hermes-agent plugins/platforms/feishu.
 * The official SDK only receives events (WSClient); sending uses the injected fetch.
 */
import type {
  Attachment,
  ChannelOwner,
  FeishuChannelView,
  ServerEvent,
  UpdateFeishuChannelRequest,
} from "@pibot/protocol";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { SettingsRepoLike } from "../contracts.js";
import { describeError, HttpError, isRecord } from "../errors.js";
import type { FileSecretsStore } from "../secrets.js";
import { safeMediaPath } from "./media-path.js";
import { abortableSleep, isPreConnectError, timeoutSignal } from "./net.js";
import { Pairing } from "./pairing.js";
import { PhoneRelay } from "./phone-relay.js";
import { splitChannelText } from "./split-text.js";
import { storedOwner } from "./telegram.js";

export const FEISHU_SETTINGS_KEY = "feishu";
export const FEISHU_OPEN_API = "https://open.feishu.cn";
const TEXT_LIMIT = 4000;
const APPROVAL_COMMAND_LIMIT = 3500;
export const FEISHU_UNREADABLE_TEXT = "我现在只能读文字，图片、语音和文件还看不了。";
const TOKEN_SKEW_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Uploads can carry up to tens of MB (images 10 MB, files 30 MB). */
const MEDIA_TIMEOUT_MS = 120_000;
/**
 * Feishu Open Platform upload limits:
 * - POST /open-apis/im/v1/images (image_type=message): 10 MB max.
 * - POST /open-apis/im/v1/files (file_type=stream): 30 MB max.
 * Source: Feishu Open Platform docs 《上传图片》 and 《上传文件》.
 */
const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024;
const SEND_ATTEMPTS = 3;
const RETRY_START_MS = 1000;
/**
 * Rate limited. Source: Feishu Open Platform docs, 《错误码》 (server error codes):
 * 230020 = a message API call (im/v1/messages) was rate limited; 99991400 = a message-stream API
 * call was rate limited, with HTTP status 429 (400 on older API versions).
 */
const RATE_LIMITED_CODES = new Set([99991400, 230020]);
/**
 * The tenant_access_token was rejected; drop the cached one and fetch a new one. Source: Feishu
 * Open Platform docs, 《如何解决 tenant token invalid (99991663) 错误》; also errCodeTenantAccessTokenInvalid
 * in larksuite/oapi-sdk-go core/constants.go. Deliberately left out: 99991661 (Authorization
 * header missing), 99991664 (app_access_token invalid) and 99991668 (user_access_token invalid):
 * this channel only ever sends a tenant token, so none of them means "refresh it".
 */
const TOKEN_INVALID_CODES = new Set([99991663]);
/**
 * The app was not granted a scope the call needs. Source: Feishu Open Platform docs, 《通用错误码》.
 * Text goes out, so in practice this is an upload without im:resource; it fails every attachment.
 */
const SCOPE_MISSING_CODE = 99991672;
export const FEISHU_UPLOAD_DENIED_TEXT =
  "飞书应用没有上传图片和文件的权限，附件发不出去。请在飞书开放平台开通 im:resource 并发布新版本";
export const FEISHU_PAIRED_TEXT = "已绑定，现在可以直接对话。";
export const FEISHU_PAIRING_WRONG_TEXT = "配对码不对或已过期，请在 BadBot 设置里重新获取。";

export interface FeishuInbound {
  botId: string;
  text: string;
  channelMessageId?: string;
}

export type InboundResult = { ok: true } | { ok: false; code: string; message: string };

export interface FeishuChannelLike {
  view(): FeishuChannelView;
  update(request: UpdateFeishuChannelRequest): Promise<FeishuChannelView>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** One im.message.receive_v1 event as the long connection delivers it (event body plus event_id). */
  handleMessage(event: unknown): Promise<void>;
  handleServerEvent(event: ServerEvent): void;
  /** Tests await this after handleServerEvent. */
  flush(): Promise<void>;
}

interface ChannelLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface FeishuChannelOptions {
  secrets: FileSecretsStore;
  settings: SettingsRepoLike;
  fetchFn: typeof fetch;
  dataDir: string;
  sendInbound: (input: FeishuInbound) => Promise<InboundResult>;
  /** Where refused group messages are noted, so the owner can see why the bot stayed quiet. */
  log?: ChannelLog;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Inject the event transport so tests never load the SDK or open a network connection. */
  connectEvents?: FeishuConnectEvents;
}

export type FeishuConnectionState = "connecting" | "connected" | "error";

export interface FeishuEventHandlers {
  onMessage(event: unknown): Promise<void>;
  onState(state: FeishuConnectionState, error?: string): void;
}

export interface FeishuEventConnection {
  close(): Promise<void>;
}

export type FeishuConnectEvents = (
  creds: { appId: string; appSecret: string },
  handlers: FeishuEventHandlers,
) => FeishuEventConnection;

/**
 * The SDK is dynamically imported so injected transports do not load it in unit tests.
 * @larksuiteoapi/node-sdk 1.77.0 is MIT licensed.
 */
const defaultConnectEvents: FeishuConnectEvents = (creds, handlers) => {
  let client: import("@larksuiteoapi/node-sdk").WSClient | undefined;
  let closed = false;
  const ready = import("@larksuiteoapi/node-sdk").then(({ EventDispatcher, WSClient }) => {
    if (closed) return;
    client = new WSClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      onReady: () => handlers.onState("connected"),
      onReconnecting: () => handlers.onState("connecting"),
      onReconnected: () => handlers.onState("connected"),
      onError: (error) => handlers.onState("error", describeError(error)),
    });
    const eventDispatcher = new EventDispatcher({}).register({
      "im.message.receive_v1": async (event: unknown) => handlers.onMessage(event),
    });
    void client.start({ eventDispatcher }).catch((error: unknown) => handlers.onState("error", describeError(error)));
  }).catch((error: unknown) => {
    handlers.onState("error", describeError(error));
  });
  return {
    async close(): Promise<void> {
      closed = true;
      await ready;
      client?.close({ force: true });
    },
  };
};

interface FeishuStored {
  enabled: boolean;
  botId: string | null;
  /** Paired from a p2p chat, so replies never reach a group (a Feishu chat id does not say which). */
  owner: ChannelOwner | null;
  appId: string | null;
  error: string | null;
  /** Uploads are refused while text still goes out, so a sent reply must not clear this. */
  uploadError: string | null;
}

const DEFAULT_STORED: FeishuStored = {
  enabled: false,
  botId: null,
  owner: null,
  appId: null,
  error: null,
  uploadError: null,
};

function asStored(value: unknown): FeishuStored {
  if (!isRecord(value)) return { ...DEFAULT_STORED };
  const appId = value["appId"];
  const botId = value["botId"];
  const error = value["error"];
  const uploadError = value["uploadError"];
  // Before owners, settings kept an allowlist plus the ids a p2p message came from: the first
  // allowed direct chat becomes the owner.
  const allowed = Array.isArray(value["allowedChatIds"]) ? value["allowedChatIds"] : [];
  const p2p = Array.isArray(value["p2pChatIds"]) ? value["p2pChatIds"] : [];
  const legacy = allowed.find((id): id is string => typeof id === "string" && id !== "" && p2p.includes(id));
  return {
    enabled: value["enabled"] === true,
    botId: typeof botId === "string" && botId !== "" ? botId : null,
    owner: storedOwner(value["owner"]) ?? (legacy !== undefined ? { id: legacy, label: null } : null),
    appId: typeof appId === "string" && appId !== "" ? appId : null,
    error: typeof error === "string" && error !== "" ? error : null,
    uploadError: typeof uploadError === "string" && uploadError !== "" ? uploadError : null,
  };
}

function extractPostText(parsed: Record<string, unknown>): string | undefined {
  const post = Array.isArray(parsed["content"])
    ? parsed
    : isRecord(parsed["zh_cn"])
      ? parsed["zh_cn"]
      : Object.values(parsed).find(isRecord);
  if (post === undefined) return undefined;
  const lines: string[] = [];
  if (typeof post["title"] === "string" && post["title"].trim() !== "") {
    lines.push(post["title"].trim());
  }
  if (Array.isArray(post["content"])) {
    for (const paragraph of post["content"]) {
      if (!Array.isArray(paragraph)) continue;
      let line = "";
      for (const element of paragraph) {
        if (!isRecord(element)) continue;
        const tag = element["tag"];
        if ((tag === "text" || tag === "a") && typeof element["text"] === "string") {
          line += element["text"];
        }
      }
      if (line.trim() !== "") lines.push(line);
    }
  }
  const joined = lines.join("\n");
  return joined.trim() !== "" ? joined : undefined;
}

function messageText(content: string, messageType: string): string | undefined {
  if (messageType !== "text" && messageType !== "post") return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    if (!isRecord(parsed)) return undefined;
    if (messageType === "post") return extractPostText(parsed);
    const text = parsed["text"];
    return typeof text === "string" && text.trim() !== "" ? text : undefined;
  } catch {
    return undefined;
  }
}

function clipText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function formatAskNotice(question: string, options: string[]): string {
  const optionsLine = options.length > 0 ? `\n选项：${options.join(" / ")}` : "";
  return `有个问题需要你回答：${question}${optionsLine}。`;
}

/** A refusal from the Open API, with Feishu's code when the reply carried one. */
class FeishuApiError extends Error {
  readonly code: number | undefined;

  constructor(message: string, code: number | undefined) {
    super(message);
    this.code = code;
  }
}

function attachmentNotice(count: number): string {
  return `这条回复带有 ${String(count)} 个附件，飞书里暂时看不了，请在网页端查看。`;
}

export class FeishuChannel implements FeishuChannelLike {
  private readonly secrets: FileSecretsStore;
  private readonly settings: SettingsRepoLike;
  private readonly fetchFn: typeof fetch;
  private readonly dataDir: string;
  private readonly sendInbound: FeishuChannelOptions["sendInbound"];
  private readonly log: ChannelLog | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly connectEvents: FeishuConnectEvents;
  private readonly relay: PhoneRelay;
  private cachedToken: { value: string; expireAt: number } | undefined;
  private readonly pairing: Pairing;
  private connection: FeishuEventConnection | null = null;
  private connectionGeneration = 0;
  private connectionState: FeishuConnectionState | "off" = "off";
  private lastEventAt: number | null = null;

  constructor(options: FeishuChannelOptions) {
    this.secrets = options.secrets;
    this.settings = options.settings;
    this.fetchFn = options.fetchFn;
    this.dataDir = options.dataDir;
    this.sendInbound = options.sendInbound;
    this.log = options.log;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
    this.connectEvents = options.connectEvents ?? defaultConnectEvents;
    this.pairing = new Pairing(this.now);
    this.relay = new PhoneRelay({
      binding: () => {
        const stored = this.readStored();
        return { enabled: stored.enabled, botId: stored.botId };
      },
      targets: () => this.targets(),
      sendReply: (chatIds, text, attachments) => this.sendReply(chatIds, text, attachments),
      // A reply here is a new message in the bot's private chat, which voids that chat's open card
      // (chat-deliver): an approval expires, a question takes the reply as its answer. A room's
      // card is not touched and still waits on the web page.
      sendApproval: (chatIds, event) => {
        const command = clipText(event.command, APPROVAL_COMMAND_LIMIT);
        const hint = event.roomId === undefined ? "请到网页端处理；在这里回复会取消这次操作。" : "请在网页端处理。";
        return this.sendChunkedToChats(chatIds, `需要你确认：${command}。${hint}`);
      },
      sendAsk: (chatIds, event) => {
        const hint = event.roomId === undefined ? "直接在这里回复就行。" : "请在网页端回答。";
        return this.sendChunkedToChats(chatIds, `${formatAskNotice(event.question, event.options)}${hint}`);
      },
      outboundError: () => this.readStored().error ?? undefined,
      setOutboundError: (message) => {
        const stored = this.readStored();
        stored.error = message ?? null;
        this.writeStored(stored);
      },
      log: this.log,
    });
  }

  view(): FeishuChannelView {
    const stored = this.readStored();
    const secret = this.secrets.getFeishu();
    const configured = stored.appId !== null && secret.appSecret !== undefined;
    const error = stored.error ?? stored.uploadError;
    const view: FeishuChannelView = {
      enabled: stored.enabled,
      configured,
      botId: stored.botId,
      owner: stored.owner,
      pairing: this.pairing.view(),
      status:
        this.connectionState === "off"
          ? "off"
          : this.connectionState === "connecting"
            ? "connecting"
            : error !== null
              ? "error"
              : this.connectionState,
      lastEventAt: this.lastEventAt,
    };
    if (error !== null) view.error = error;
    return view;
  }

  async update(request: UpdateFeishuChannelRequest): Promise<FeishuChannelView> {
    const stored = this.readStored();
    if (request.appId === null || request.appId?.trim() === "") {
      await this.stop();
      this.secrets.setFeishu({ appSecret: null, verificationToken: null });
      this.cachedToken = undefined;
      this.pairing.cancel();
      stored.appId = null;
      stored.enabled = false;
    } else if (request.appId !== undefined || (request.appSecret !== undefined && request.appSecret.trim() !== "")) {
      await this.connect(stored, request);
      if (this.connection !== null) await this.stop();
    }
    if (request.enabled !== undefined) {
      stored.enabled = request.enabled;
    }
    if (request.botId !== undefined) stored.botId = request.botId;
    if (request.pairing === "start") this.pairing.start();
    if (request.pairing === "cancel") this.pairing.cancel();
    stored.error = null;
    stored.uploadError = null;
    this.writeStored(stored);
    if (stored.enabled) await this.start();
    else await this.stop();
    return this.view();
  }

  async start(): Promise<void> {
    const stored = this.readStored();
    const appSecret = this.secrets.getFeishu().appSecret;
    if (!stored.enabled || stored.appId === null || appSecret === undefined || this.connection !== null) return;
    const generation = ++this.connectionGeneration;
    this.connectionState = "connecting";
    this.lastEventAt = null;
    const handlers: FeishuEventHandlers = {
      onMessage: async (event) => {
        if (generation !== this.connectionGeneration) return;
        this.lastEventAt = this.now();
        await this.handleMessage(event);
      },
      onState: (state, error) => {
        if (generation !== this.connectionGeneration) return;
        this.connectionState = state;
        if (error !== undefined) {
          const current = this.readStored();
          current.error = error;
          this.writeStored(current);
        } else if (state === "connected") {
          const current = this.readStored();
          if (current.error !== null) {
            current.error = null;
            this.writeStored(current);
          }
        }
      },
    };
    try {
      this.connection = this.connectEvents({ appId: stored.appId, appSecret }, handlers);
    } catch (error) {
      this.connectionState = "error";
      const current = this.readStored();
      current.error = describeError(error);
      this.writeStored(current);
    }
  }

  async stop(): Promise<void> {
    ++this.connectionGeneration;
    const connection = this.connection;
    this.connection = null;
    this.connectionState = "off";
    this.lastEventAt = null;
    if (connection !== null) await connection.close();
  }

  /** Merge new credentials over the stored ones, check a tenant token, then store and enable them. */
  private async connect(stored: FeishuStored, request: UpdateFeishuChannelRequest): Promise<void> {
    const current = this.secrets.getFeishu();
    const appId = request.appId?.trim() || stored.appId;
    const appSecret = request.appSecret?.trim() || current.appSecret;
    if (appId === null || appSecret === undefined) {
      const missing: Record<string, string> = {};
      if (appId === null) missing["appId"] = "请填写 App ID";
      if (appSecret === undefined) missing["appSecret"] = "请填写 App Secret";
      throw new HttpError(400, "validation", Object.values(missing).join("、"), missing);
    }
    try {
      this.cachedToken = await this.fetchTenantToken(appId, appSecret);
    } catch (error) {
      const reason = `飞书拒绝了这组凭证：${describeError(error)}`;
      throw new HttpError(400, "validation", reason, { appSecret: reason });
    }
    this.secrets.setFeishu({ appSecret });
    // Chat ids belong to one app: another app cannot reach the old owner.
    if (appId !== stored.appId) stored.owner = null;
    stored.appId = appId;
    stored.enabled = true;
    if (stored.owner === null) this.pairing.start();
  }

  async handleMessage(body: unknown): Promise<void> {
    if (!isRecord(body)) return;
    const stored = this.readStored();
    if (!stored.enabled) return;
    const sender = isRecord(body["sender"]) ? body["sender"] : undefined;
    if (sender !== undefined && sender["sender_type"] === "app") return;
    const message = isRecord(body["message"]) ? body["message"] : undefined;
    if (message === undefined) return;
    const chatId = typeof message["chat_id"] === "string" ? message["chat_id"] : "";
    const messageType = typeof message["message_type"] === "string" ? message["message_type"] : "";
    const content = typeof message["content"] === "string" ? message["content"] : "";
    const text = messageText(content, messageType);
    const unreadable = text === undefined && messageType !== "" && messageType !== "text" && messageType !== "system";
    if (chatId === "" || (text === undefined && !unreadable)) return;
    // Anyone in a group would speak as the owner and read the owner's chat: direct chats only,
    // whatever the allowlist says.
    const chatType = typeof message["chat_type"] === "string" ? message["chat_type"] : "";
    if (chatType !== "p2p") {
      this.log?.warn({ chatId, chatType }, "feishu message refused: only p2p chats reach the bot");
      return;
    }
    const isOwner = stored.owner?.id === chatId;
    const pairing = this.pairing.redeem(text ?? "", isOwner);
    if (pairing === "paired") {
      stored.owner = { id: chatId, label: null };
      this.writeStored(stored);
      this.relay.enqueue("paired", () => this.sendText(chatId, FEISHU_PAIRED_TEXT));
      return;
    }
    if (!isOwner) {
      if (pairing === "wrong") this.relay.enqueue("pairing", () => this.sendText(chatId, FEISHU_PAIRING_WRONG_TEXT));
      return;
    }
    if (stored.botId === null) {
      return;
    }
    if (text === undefined) {
      this.relay.enqueue("unreadable", () => this.sendText(chatId, FEISHU_UNREADABLE_TEXT));
      return;
    }
    const messageId = typeof message["message_id"] === "string" && message["message_id"] !== "" ? message["message_id"] : undefined;
    const eventId = typeof body["event_id"] === "string" && body["event_id"] !== "" ? body["event_id"] : undefined;
    const identity = messageId !== undefined ? ["message", messageId] : eventId !== undefined ? ["event", eventId] : undefined;
    const channelMessageId = identity === undefined ? undefined : `feishu:${createHash("sha256").update(JSON.stringify([stored.appId, chatId, ...identity])).digest("hex")}`;
    const result = await this.sendInbound({ botId: stored.botId, text, ...(channelMessageId !== undefined ? { channelMessageId } : {}) });
    if (result.ok) {
      this.relay.markInbound(stored.botId);
    } else {
      // Tell the owner why, like Telegram does. An error status would only make Feishu redeliver
      // the same message four times over six hours, with the same outcome and no word in the chat.
      const notice = result.message;
      this.relay.enqueue("inbound.failed", () => this.sendText(chatId, notice));
    }
  }

  handleServerEvent(event: ServerEvent): void {
    this.relay.handleServerEvent(event);
  }

  async flush(): Promise<void> {
    await this.relay.flush();
  }

  private targets(): string[] {
    const owner = this.readStored().owner;
    return owner === null ? [] : [owner.id];
  }

  private async sendReply(chatIds: string[], text: string, attachments: Attachment[] | undefined): Promise<void> {
    const media = attachments ?? [];
    for (const chatId of chatIds) {
      if (text.trim() !== "") {
        await this.sendChunked(chatId, text);
      }
      let failed = 0;
      for (const item of media) {
        try {
          await this.sendAttachment(chatId, item);
          this.setUploadError(null);
        } catch (error) {
          failed += 1;
          this.log?.warn({ chatId, kind: item.kind, err: describeError(error) }, "feishu attachment send failed");
          // Only a missing scope goes to settings: a file too big or a timeout fails just this one.
          if (error instanceof FeishuApiError && error.code === SCOPE_MISSING_CODE) {
            this.setUploadError(FEISHU_UPLOAD_DENIED_TEXT);
          }
        }
      }
      if (failed > 0) {
        await this.sendText(chatId, attachmentNotice(failed));
      }
    }
  }

  private async sendChunked(chatId: string, text: string): Promise<void> {
    for (const chunk of splitChannelText(text, TEXT_LIMIT)) {
      await this.sendText(chatId, chunk);
    }
  }

  private async sendChunkedToChats(chatIds: string[], text: string): Promise<void> {
    for (const chatId of chatIds) {
      await this.sendChunked(chatId, text);
    }
  }

  /**
   * Uploads one attachment and sends it as a Feishu image or file message.
   * Source: Feishu Open Platform docs 《上传图片》《上传文件》《发送消息》.
   */
  private async sendAttachment(chatId: string, attachment: Attachment): Promise<void> {
    const full = safeMediaPath(this.dataDir, attachment.url);
    if (full === undefined) throw new Error(`not a media file: ${attachment.url}`);
    const maxBytes = attachment.kind === "image" ? FEISHU_IMAGE_MAX_BYTES : FEISHU_FILE_MAX_BYTES;
    const { size } = statSync(full);
    if (size > maxBytes) {
      throw new Error(`file exceeds Feishu limit (${String(size)} > ${String(maxBytes)} bytes)`);
    }
    const bytes = readFileSync(full);
    const fallbackName = basename(full) || "file";
    const fileName =
      attachment.name !== undefined && attachment.name.trim() !== "" ? attachment.name.trim() : fallbackName;
    const mimeType =
      attachment.mimeType ?? (attachment.kind === "image" ? "image/png" : "application/octet-stream");
    if (attachment.kind === "image") {
      const imageKey = await this.uploadImage(bytes, fileName, mimeType);
      await this.sendImMessage(chatId, "image", { image_key: imageKey });
      return;
    }
    const fileKey = await this.uploadFile(bytes, fileName, mimeType);
    await this.sendImMessage(chatId, "file", { file_key: fileKey });
  }

  /** POST /open-apis/im/v1/images (image_type=message). Source: Feishu Open Platform docs 《上传图片》. */
  private async uploadImage(bytes: Buffer, fileName: string, mimeType: string): Promise<string> {
    const payload = await this.imCall((token) => {
      const form = new FormData();
      form.append("image_type", "message");
      form.append("image", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
      return {
        url: `${FEISHU_OPEN_API}/open-apis/im/v1/images`,
        init: {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: form,
        },
      };
    }, MEDIA_TIMEOUT_MS);
    const data = isRecord(payload["data"]) ? payload["data"] : undefined;
    const imageKey = data !== undefined && typeof data["image_key"] === "string" ? data["image_key"] : "";
    if (imageKey === "") throw new Error("飞书上传图片未返回 image_key");
    return imageKey;
  }

  /** POST /open-apis/im/v1/files (file_type=stream). Source: Feishu Open Platform docs 《上传文件》. */
  private async uploadFile(bytes: Buffer, fileName: string, mimeType: string): Promise<string> {
    const payload = await this.imCall((token) => {
      const form = new FormData();
      form.append("file_type", "stream");
      form.append("file_name", fileName);
      form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
      return {
        url: `${FEISHU_OPEN_API}/open-apis/im/v1/files`,
        init: {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: form,
        },
      };
    }, MEDIA_TIMEOUT_MS);
    const data = isRecord(payload["data"]) ? payload["data"] : undefined;
    const fileKey = data !== undefined && typeof data["file_key"] === "string" ? data["file_key"] : "";
    if (fileKey === "") throw new Error("飞书上传文件未返回 file_key");
    return fileKey;
  }

  private async tenantToken(): Promise<string> {
    if (this.cachedToken !== undefined && this.cachedToken.expireAt - TOKEN_SKEW_MS > this.now()) {
      return this.cachedToken.value;
    }
    const stored = this.readStored();
    const appSecret = this.secrets.getFeishu().appSecret;
    if (stored.appId === null || appSecret === undefined) {
      throw new Error("未配置飞书 App ID / App Secret");
    }
    this.cachedToken = await this.fetchTenantToken(stored.appId, appSecret);
    return this.cachedToken.value;
  }

  private async fetchTenantToken(appId: string, appSecret: string): Promise<{ value: string; expireAt: number }> {
    const now = this.now();
    const response = await this.fetchFn(`${FEISHU_OPEN_API}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: timeoutSignal(REQUEST_TIMEOUT_MS),
    });
    const payload: unknown = await response.json();
    if (!isRecord(payload) || payload["code"] !== 0 || typeof payload["tenant_access_token"] !== "string") {
      const message =
        isRecord(payload) && typeof payload["msg"] === "string" ? payload["msg"] : `HTTP ${response.status}`;
      throw new Error(message);
    }
    const expire = typeof payload["expire"] === "number" ? payload["expire"] : 7200;
    return { value: payload["tenant_access_token"], expireAt: now + expire * 1000 };
  }

  /**
   * Retries a rate limit (with backoff), a revoked tenant token (fetched again) and a refused
   * connection. Never a timeout or a 5xx, which may follow a message the chat already shows.
   */
  private async imCall(
    makeInit: (token: string) => { url: string; init: RequestInit },
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.tenantToken();
      const { url, init } = makeInit(token);
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          ...init,
          signal: timeoutSignal(timeoutMs),
        });
      } catch (error) {
        if (attempt >= SEND_ATTEMPTS || !isPreConnectError(error)) throw error;
        await this.sleep(RETRY_START_MS * attempt);
        continue;
      }
      const payload: unknown = await response.json().catch(() => undefined);
      if (response.ok && isRecord(payload) && payload["code"] === 0) return payload;
      const code = isRecord(payload) && typeof payload["code"] === "number" ? payload["code"] : undefined;
      if (attempt < SEND_ATTEMPTS && code !== undefined && TOKEN_INVALID_CODES.has(code)) {
        this.cachedToken = undefined;
        continue;
      }
      if (attempt < SEND_ATTEMPTS && (response.status === 429 || (code !== undefined && RATE_LIMITED_CODES.has(code)))) {
        await this.sleep(RETRY_START_MS * 2 ** (attempt - 1));
        continue;
      }
      const message = isRecord(payload) && typeof payload["msg"] === "string" ? payload["msg"] : `HTTP ${response.status}`;
      throw new FeishuApiError(`飞书发信失败：${message}`, code);
    }
  }

  /** POST /open-apis/im/v1/messages?receive_id_type=chat_id. Source: Feishu Open Platform docs 《发送消息》. */
  private async sendImMessage(chatId: string, msgType: string, content: Record<string, unknown>): Promise<void> {
    await this.imCall((token) => ({
      url: `${FEISHU_OPEN_API}/open-apis/im/v1/messages?receive_id_type=chat_id`,
      init: {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          receive_id: chatId,
          msg_type: msgType,
          content: JSON.stringify(content),
        }),
      },
    }));
  }

  private async sendText(chatId: string, text: string): Promise<void> {
    await this.sendImMessage(chatId, "text", { text });
  }

  private setUploadError(message: string | null): void {
    const stored = this.readStored();
    if (stored.uploadError === message) return;
    stored.uploadError = message;
    this.writeStored(stored);
  }

  private readStored(): FeishuStored {
    return asStored(this.settings.get(FEISHU_SETTINGS_KEY));
  }

  private writeStored(stored: FeishuStored): void {
    this.settings.set(FEISHU_SETTINGS_KEY, stored);
  }
}

export function createFeishuChannel(options: FeishuChannelOptions): FeishuChannel {
  return new FeishuChannel(options);
}
