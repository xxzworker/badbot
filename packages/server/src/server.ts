import { join } from "node:path";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { BrowserHandoverGate } from "@pibot/core";
import {
  WS_PATH,
  type Attachment,
  type BotConfigView,
  type BotId,
  type ModelOption,
  type ServerEvent,
} from "@pibot/protocol";
import type { BotConfig, BrandConfig } from "./config.js";
import { DEFAULT_BUSY_MODE } from "./config.js";
import { createBrandingService, type BrandingService } from "./branding.js";
import type {
  AppStoreLike,
  BusyInputMode,
  DecideInbound,
  ReadHistory,
  McpHostLike,
  RoomHostLike,
  ReactionsRepoLike,
  SessionPoolLike,
  WakeupService,
  ApprovalControllerLike,
  AskUserControllerLike,
  SecretRequestControllerLike,
  JobRuntimeLike,
  InboxRepoLike,
  SkillsAccess,
} from "./contracts.js";
import { describeError, HttpError, isRecord, stringField } from "./errors.js";
import {
  applyPersonaChange,
  registerHttpRoutes,
  lookupPrincipal,
  requirePrincipal,
  resetBotConversation,
  stillAuthorized,
  wsAuthorized,
  clientIp,
  type HttpDeps,
} from "./routes.js";
import type { FeishuChannelLike } from "./channels/feishu.js";
import type { TelegramChannelLike } from "./channels/telegram.js";
import { FileSecretsStore } from "./secrets.js";
import { isLoopbackAddress, originAllowed, setupAllowedHere } from "./auth.js";
import type { LocalLoginToken } from "./auth.js";
import { PushService, type PushServiceLike } from "./push.js";
import { createWebSocketTransport } from "./ws.js";
import {
  createChatHandlers,
  type ChatHandlers,
} from "./chat.js";
import { createReactionHandlers, type ReactionHandlers } from "./reactions.js";
import { createRoomHandlers, type RoomHandlers } from "./room-handlers.js";
import { createInboundTracker } from "./inbound.js";
import { createBroadcaster } from "./broadcast.js";
import { createFrameDispatcher, type FrameDispatcher } from "./dispatch.js";
import { registerBrowserScreenRoutes, type BrowserScreenDeps } from "./routes-browser.js";
import { createServerMetrics } from "./server-metrics.js";
import { createChannelRuntime } from "./channel-runtime.js";
import { subscribeSessionEvents } from "./event-subscription.js";
export { SLOW_CONSUMER_BUFFER_BYTES, shouldDropSlowConsumer } from "./ws.js";
const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";
/** Hard cap for one JSON WebSocket frame before ws buffers it in memory. */
export const MAX_WS_FRAME_BYTES = 1024 * 1024;

export interface PibotServerOptions {
  pool: SessionPoolLike;
  bots: BotConfig[];
  dataDir: string;
  workspaceDir?: string;
  /** Injected from @pibot/core (policy/router.ts). */
  decideInbound: DecideInbound;
  /** Injected from @pibot/core (history.ts). */
  readHistory: ReadHistory;
  busyMode?: BusyInputMode;
  /** When set, the WS handshake must carry ?token=<value> (PIBOT_TOKEN). */
  token?: string;
  logger?: boolean;
  store?: AppStoreLike;
  secrets?: FileSecretsStore;
  listModels?: () => ModelOption[];
  fetchFn?: typeof fetch;
  now?: () => number;
  defaultModel?: string;
  trustProxy?: boolean;
  /** with trustProxy: proxy IPs/CIDRs to trust; empty or absent = loopback only */
  trustedProxies?: string[];
  wakeups?: WakeupService;
  /** Delivers a webhook payload to a bot without blocking the 202 response. */
  deliverExternalEvent?: (botId: string, source: string, body: string) => void;
  skills?: SkillsAccess;
  approvalGate?: ApprovalControllerLike;
  askUserGate?: AskUserControllerLike;
  secretGate?: SecretRequestControllerLike;
  /** What running helpers see on their screens, one frame per step. */
  helperScreens?: HttpDeps["helperScreens"];
  /** The browser's screen and the hand-over that gives the owner its mouse and keyboard. */
  browser?: {
    screen: Pick<BrowserScreenDeps, "display" | "unavailable">;
    handover: Pick<BrowserHandoverGate, "current" | "resolve" | "take" | "onOwnerHold">;
  };
  /** Close pending bot-to-bot asks; returns peers messaged with priority. */
  abortAsks?: (botId: string) => string[];
  jobRuntime?: JobRuntimeLike;
  rooms?: RoomHostLike;
  /** Owner reactions on direct-chat and room messages. */
  reactions?: ReactionsRepoLike;
  /**
   * Leave a note for a bot without starting a turn: the owner reacted to its message.
   * Implemented over BotSession.leaveNote in main.ts.
   */
  leaveNote?: (botId: string, text: string) => Promise<void>;
  /** Durable inbox for direct-chat user messages (M1.9). */
  inbox?: InboxRepoLike;
  /** Appends a visible system notice to a bot's transcript (core/history.ts). */
  appendSessionNotice?: (input: { botId: string; text: string }) => void;
  pushService?: PushServiceLike;
  mcp?: McpHostLike;
  ssh?: import("./routes-hosts.js").HostRouteDeps["ssh"];
  backup?: (archivePath: string) => void;
  version?: string;
  /** observes every broadcast event (main.ts uses it to keep the search index current) */
  onEvent?: (event: ServerEvent) => void;
  /** Chinese error when the bot's chat provider is not ready; undefined = ok. */
  chatReady?: (botId: string) => string | undefined;
  localLogin?: LocalLoginToken;
  brand?: BrandConfig;
  minPasswordLength?: number;
  branding?: BrandingService;
}

export interface ListenOptions {
  port?: number;
  host?: string;
}

export interface PibotServer {
  app: FastifyInstance;
  /** Start listening; resolves with the base URL. Tests use the default (port 0). */
  listen(options?: ListenOptions): Promise<string>;
  close(): Promise<void>;
  broadcast(event: ServerEvent): void;
  /** Queue a fenced bot-to-bot message in the target's direct conversation. */
  deliverBotMessage(input: {
    botId: BotId;
    text: string;
    fromBotId: BotId;
    attachments?: Attachment[];
  }): Promise<void>;
  /** Show a system row in a bot's chat without running a turn. */
  noticeBot(botId: BotId, text: string): Promise<void>;
  /** Stop the turns of the bots botId had asked (the same hop chat.abort takes). */
  stopAskPeers(botId: BotId, peers: readonly BotId[]): void;
  telegram?: TelegramChannelLike;
  feishu?: FeishuChannelLike;
  rebuildBot(botId: string): Promise<void>;
  /**
   * Startup reconciliation for the durable inbox: interrupted turns get one
   * notice, queued messages are re-delivered once in arrival order, and jobs a
   * crash left unknown are reported through the job lane. Safe to await; it
   * resolves after every bot has been handled.
   */
  recoverInbox(): Promise<void>;
}


export { INBOX_INTERRUPTED_NOTICE } from "./chat.js";
export { reactionNoteText } from "./reactions.js";



/**
 * User-facing error text. pi's own messages are English and sometimes point at
 * node_modules paths, so the common misconfiguration gets a Chinese hint.
 */
function defaultModels(): ModelOption[] {
  return [
    {
      id: DEFAULT_MODEL,
      name: "DeepSeek V4.1 Flash",
      provider: "opencode-go",
      providerName: "OpenCode Go",
      supportsImages: false,
    },
  ];
}

/** Request fields for the access log, with credential query parameters masked. */
export function requestLogFields(request: { method: string; url: string; ip?: string }): Record<string, string | undefined> {
  return {
    method: request.method,
    url: request.url.replace(/([?&])([^=&#]+)=[^&#]*/g, (parameter: string, separator: string, rawKey: string) => {
      let key = rawKey;
      try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch { /* Keep malformed keys literal. */ }
      return /^(?:token|key|api_key|secret)$/i.test(key) ? `${separator}${rawKey}=***` : parameter;
    }),
    remoteAddress: request.ip,
  };
}

/**
 * pino options for the server log. `base: null` drops pino's default pid and hostname, so a log pasted into a
 * public issue does not name the machine.
 */
export const LOGGER_OPTIONS = { base: null, serializers: { req: requestLogFields } };

export async function createPibotServer(options: PibotServerOptions): Promise<PibotServer> {
  const trustProxy = options.trustProxy === true;
  const app = Fastify({
    // pino logs every request URL; WS clients may authenticate with ?token=, which must not reach the log.
    logger: options.logger === true ? LOGGER_OPTIONS : false,
    trustProxy: !trustProxy
      ? false
      : options.trustedProxies !== undefined && options.trustedProxies.length > 0
        ? options.trustedProxies
        : (address: string) => isLoopbackAddress(address),
  });
  // Treat an empty application/json body as "no body" (logout, reset, DELETE from
  // fetch/curl often send the header anyway). Non-empty bodies keep Fastify's
  // default parser with prototype-poisoning protection.
  const defaultJsonParser = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text.trim() === "") {
      done(null, undefined);
      return;
    }
    defaultJsonParser(request, text, done);
  });
  // Plugins inherit the handler present when they register their routes.
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send(error.toBody());
    }
    const status = isRecord(error) ? error["statusCode"] : undefined;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500) {
      const message = status === 413 ? "请求内容过大" : status === 415 ? "不支持这种请求格式" : "请求格式无效";
      return reply.code(status).send({ code: "validation", message });
    }
    request.log.error({ err: describeError(error) }, "unhandled");
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
    reply.header("x-frame-options", "DENY");
    if (reply.getHeader("content-security-policy") === undefined) {
      reply.header("content-security-policy", "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'");
    }
  });
  // History pages and tool output are repetitive JSON; frames under 1 KB (stream deltas) go as-is.
  await app.register(websocket, { options: { maxPayload: MAX_WS_FRAME_BYTES, perMessageDeflate: { threshold: 1024 } } });

  const busyMode = options.busyMode ?? DEFAULT_BUSY_MODE;
  let wsTransport: ReturnType<typeof createWebSocketTransport>;
  const inbound = createInboundTracker(options.inbox);
  const { pendingInbound, pendingSteers, deliveredSteerTexts, stampedUsers } = inbound;
  let chatHandlers!: ChatHandlers;
  let reactionHandlers!: ReactionHandlers;
  let roomHandlers!: RoomHandlers;
  const inbox = options.inbox;
  let telegram: TelegramChannelLike | undefined;
  let feishu: FeishuChannelLike | undefined;

  const nextWakeupAt = new Map<string, number>();
  const pendingRestart = new Set<string>();
  const now = options.now ?? Date.now;
  const listModels = options.listModels ?? defaultModels;
  const fetchFn = options.fetchFn ?? fetch;
  const defaultModel = options.defaultModel ?? DEFAULT_MODEL;
  const branding =
    options.branding ??
    createBrandingService({
      dataDir: options.dataDir,
      ...(options.brand !== undefined ? { brand: options.brand } : {}),
      ...(options.minPasswordLength !== undefined ? { minPasswordLength: options.minPasswordLength } : {}),
    });
  const brandName = branding.info().name;
  const secrets =
    options.secrets ?? new FileSecretsStore(join(options.dataDir, "secrets.json"));
  const pushService =
    options.pushService ??
    (options.store !== undefined
      ? new PushService({ settings: options.store.settings, secrets, now, brandName })
      : undefined);

  function listBotConfigs(): Array<BotConfig | BotConfigView> {
    if (options.store !== undefined) {
      options.store.bots.seedDefault?.(now(), defaultModel);
      return options.store.bots.list();
    }
    return options.bots;
  }

  function botConfig(botId: string): BotConfig | BotConfigView | undefined {
    if (options.store !== undefined) {
      return options.store.bots.get(botId);
    }
    return options.bots.find((bot) => bot.id === botId);
  }

  function modeFor(botId: string): BusyInputMode {
    const config = botConfig(botId);
    if (config !== undefined && "busyMode" in config) return config.busyMode;
    return busyMode;
  }

  const metrics = createServerMetrics({
    dataDir: options.dataDir,
    pool: options.pool,
    inbox,
    listBotConfigs,
    nextWakeupAt,
  });

  /** A new conversation leaves nothing of the old one waiting: its question and key cards go. */
  const dropResetCards = (event: ServerEvent): void => {
    if (event.type === "chat.reset") {
      options.askUserGate?.skipPending?.(event.botId, "private");
      options.secretGate?.skipPending?.(event.botId, "private");
    } else if (event.type === "room.reset" || event.type === "room.removed") {
      options.approvalGate?.skipRoom?.(event.roomId);
      options.askUserGate?.skipRoom?.(event.roomId);
      options.secretGate?.skipRoom?.(event.roomId);
    }
  };

  let frameDispatcher!: FrameDispatcher;
  const screenEvents: ReturnType<typeof registerBrowserScreenRoutes> = {
    onEvent: () => undefined,
    closeUnauthorized: () => undefined,
  };
  const broadcaster = createBroadcaster({
    log: app.log,
    onEvent: (event) => {
      screenEvents.onEvent(event);
      dropResetCards(event);
      options.onEvent?.(event);
    },
    botConfig: (botId) => {
      const config = botConfig(botId);
      return config === undefined ? undefined : { name: config.name };
    },
    brandName,
    ownerPreferencesJson: () => options.store?.owner.get()?.preferencesJson,
    ...(pushService !== undefined ? { pushService } : {}),
    wsTransport: () => wsTransport,
    rememberWakeups: metrics.rememberWakeups,
    telegram: () => telegram,
    feishu: () => feishu,
  });
  const { broadcast, broadcastError } = broadcaster;
  wsTransport = createWebSocketTransport({
    onMessage: (socket, payload) => {
      void frameDispatcher.handleFrame(socket, payload);
    },
    onError: (error) => {
      app.log.warn({ err: describeError(error) }, "websocket error");
    },
    onSlowConsumer: (bufferedAmount) => {
      app.log.warn({ bufferedAmount }, "dropping slow websocket consumer");
    },
  });
  frameDispatcher = createFrameDispatcher({
    log: app.log,
    wsTransport: () => wsTransport,
    chatHandlers: () => chatHandlers,
    reactionHandlers: () => reactionHandlers,
    roomHandlers: () => roomHandlers,
    botViews: metrics.botViews,
    ...(options.jobRuntime !== undefined ? { jobRuntime: options.jobRuntime } : {}),
    ...(options.approvalGate !== undefined ? { approvalGate: options.approvalGate } : {}),
    ...(options.askUserGate !== undefined ? { askUserGate: options.askUserGate } : {}),
    ...(options.secretGate !== undefined ? { secretGate: options.secretGate } : {}),
    ...(options.browser !== undefined ? { handoverGate: options.browser.handover, browserScreenReady: () => options.browser?.screen.display() !== undefined } : {}),
  });
  let httpDeps!: HttpDeps;
  httpDeps = {
    store: options.store as AppStoreLike,
    secrets,
    dataDir: options.dataDir,
    branding,
    ...(options.minPasswordLength !== undefined ? { minPasswordLength: options.minPasswordLength } : {}),
    ...(options.workspaceDir !== undefined ? { workspaceDir: options.workspaceDir } : {}),
    pool: options.pool,
    readHistory: options.readHistory,
    listModels,
    fetchFn,
    now,
    broadcast,
    pendingRestart,
    defaultModel,
    trustProxy,
    ...(inbox !== undefined ? { inbox } : {}),
    ...(options.token !== undefined ? { envToken: options.token } : {}),
    ...(options.localLogin !== undefined ? { localLogin: options.localLogin } : {}),
    ...(options.wakeups !== undefined ? { wakeups: options.wakeups } : {}),
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    ...(options.deliverExternalEvent !== undefined
      ? { deliverExternalEvent: options.deliverExternalEvent }
      : {}),
    ...(options.jobRuntime !== undefined ? { jobRuntime: options.jobRuntime } : {}),
    ...(options.rooms !== undefined ? { rooms: options.rooms } : {}),
    ...(pushService !== undefined ? { pushService } : {}),
    ...(options.mcp !== undefined ? { mcp: options.mcp } : {}),
    ...(options.helperScreens !== undefined ? { helperScreens: options.helperScreens } : {}),
    ...(options.ssh !== undefined ? { ssh: options.ssh } : {}),
    ...(options.backup !== undefined ? { backup: options.backup } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
    onAuthRevoked: () => {
      wsTransport.closeUnauthorized((request) => stillAuthorized(httpDeps, request));
      screenEvents.closeUnauthorized();
    },
    onHostChanged: async (hostId) => {
      for (const bot of options.store?.bots.list() ?? []) {
        if (bot.machine === hostId) await applyPersonaChange(httpDeps, bot.id);
      }
    },
  };

  chatHandlers = createChatHandlers({
    pool: options.pool,
    dataDir: options.dataDir,
    readHistory: options.readHistory,
    ...(inbox !== undefined ? { inbox } : {}),
    ...(options.store !== undefined ? { store: options.store } : {}),
    ...(options.rooms !== undefined ? { rooms: options.rooms } : {}),
    ...(options.reactions !== undefined ? { reactions: options.reactions } : {}),
    botConfig,
    listBotConfigs,
    modeFor,
    listModels,
    defaultModel,
    decideInbound: options.decideInbound,
    ...(options.chatReady !== undefined ? { chatReady: options.chatReady } : {}),
    ...(options.approvalGate !== undefined ? { approvalGate: options.approvalGate } : {}),
    ...(options.askUserGate !== undefined ? { askUserGate: options.askUserGate } : {}),
    ...(options.secretGate !== undefined ? { secretGate: options.secretGate } : {}),
    ...(options.abortAsks !== undefined ? { abortAsks: options.abortAsks } : {}),
    ...(options.appendSessionNotice !== undefined ? { appendSessionNotice: options.appendSessionNotice } : {}),
    broadcast,
    broadcastError,
    log: app.log,
    now,
    resetConversation: (botId) => resetBotConversation(httpDeps, botId),
    pendingInbound,
    pendingSteers,
    queueOf: inbound.queueOf,
    takeFirst: inbound.takeFirst,
  });

  reactionHandlers = createReactionHandlers({
    ...(options.rooms !== undefined ? { rooms: options.rooms } : {}),
    ...(options.reactions !== undefined ? { reactions: options.reactions } : {}),
    pool: options.pool,
    botConfig,
    readHistory: options.readHistory,
    dataDir: options.dataDir,
    broadcast,
    ...(options.leaveNote !== undefined ? { leaveNote: options.leaveNote } : {}),
    log: app.log,
  });
  roomHandlers = createRoomHandlers({
    ...(options.rooms !== undefined ? { rooms: options.rooms } : {}),
    ...(options.reactions !== undefined ? { reactions: options.reactions } : {}),
    ...(options.approvalGate !== undefined ? { approvalGate: options.approvalGate } : {}),
    ...(options.askUserGate !== undefined ? { askUserGate: options.askUserGate } : {}),
    ...(options.secretGate !== undefined ? { secretGate: options.secretGate } : {}),
  });

  if (options.store !== undefined) {
    const channels = await createChannelRuntime({
      store: options.store,
      secrets,
      fetchFn,
      dataDir: options.dataDir,
      now,
      chatHandlers,
      httpDeps,
      resetConversation: (botId) => resetBotConversation(httpDeps, botId),
      log: app.log,
      ...(options.approvalGate !== undefined ? { approvalGate: options.approvalGate } : {}),
      ...(options.askUserGate !== undefined ? { askUserGate: options.askUserGate } : {}),
    });
    telegram = channels.telegram;
    feishu = channels.feishu;
    httpDeps.telegram = telegram;
    httpDeps.feishu = feishu;
  }

  if (options.store !== undefined) {
    await registerHttpRoutes(app, httpDeps);
  }

  const unsubscribe = subscribeSessionEvents({
    pool: options.pool,
    inbound,
    chatHandlers,
    ...(inbox !== undefined ? { inbox } : {}),
    pendingInbound,
    pendingRestart,
    broadcast,
  });
  app.get(
    WS_PATH,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (options.store !== undefined) {
          if (!wsAuthorized(httpDeps, request)) {
            await reply.code(401).send({ error: "unauthorized" });
          }
          return;
        }
        if (!originAllowed(request.headers.origin, request.headers.host)) {
          await reply.code(403).send({ error: "forbidden" });
          return;
        }
        if (options.token === undefined) return;
        const query = isRecord(request.query) ? request.query : {};
        const token = stringField(query, "token");
        if (token !== options.token) {
          await reply.code(401).send({ error: "unauthorized" });
        }
      },
    },
    (socket, request) => {
      wsTransport.accept(socket, options.store !== undefined ? request : undefined);
    },
  );

  if (options.store !== undefined && options.browser !== undefined) {
    const browser = options.browser;
    Object.assign(
      screenEvents,
      registerBrowserScreenRoutes(app, {
        display: () => browser.screen.display(),
        unavailable: () => browser.screen.unavailable(),
        handover: browser.handover,
        requireOwner: (request) => void requirePrincipal(httpDeps, request),
        wsAllowed: (request) => wsAuthorized(httpDeps, request),
        log: app.log,
      }),
    );
  }

  app.get("/healthz", async (request) => {
    const principal = options.store === undefined ? undefined : lookupPrincipal(httpDeps, request);
    const remoteAddress = request.socket.remoteAddress;
    if (
      principal === undefined &&
      !setupAllowedHere({
        ip: clientIp(request, trustProxy),
        ...(remoteAddress === undefined ? {} : { remoteAddress }),
        headers: request.headers,
      })
    ) {
      return {
        ok: true,
        ...(options.version !== undefined ? { version: options.version } : {}),
      };
    }
    const stats = metrics.poolStats();
    return {
      ok: true,
      ...(options.version !== undefined ? { version: options.version } : {}),
      liveSessions: stats.liveSessions,
      pooledBots: stats.pooledBots,
      wsClients: wsTransport.clientCount(),
      inboxQueuedRows: metrics.queuedInboxRows(),
      unknownJobs: options.jobRuntime?.listUnknown?.().length ?? 0,
      evictionsSinceBoot: stats.evictionsSinceBoot,
      slowConsumerDrops: wsTransport.slowConsumerDrops(),
    };
  });

  app.addHook("onClose", async () => {
    unsubscribe();
    if (telegram !== undefined) await telegram.stop();
    if (feishu !== undefined) await feishu.stop();
    wsTransport.close();
  });

  return {
    app,
    broadcast,
    rebuildBot: async (botId: string) => {
      if (options.store === undefined) return;
      await applyPersonaChange(httpDeps, botId);
    },
    recoverInbox: chatHandlers.recoverInbox,
    deliverBotMessage: chatHandlers.deliverBotMessage,
    noticeBot: chatHandlers.noticeBot,
    stopAskPeers: chatHandlers.stopAskPeers,
    async listen(listenOptions?: ListenOptions): Promise<string> {
      return await app.listen({
        port: listenOptions?.port ?? 0,
        host: listenOptions?.host ?? "127.0.0.1",
      });
    },
    async close(): Promise<void> {
      await app.close();
    },
    ...(telegram !== undefined ? { telegram } : {}),
    ...(feishu !== undefined ? { feishu } : {}),
  };
}
