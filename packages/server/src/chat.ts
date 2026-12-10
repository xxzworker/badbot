import type {
  Attachment,
  BotConfigView,
  BotId,
  ChatMessage,
  ModelOption,
  ResponseResult,
  ServerEvent,
} from "@pibot/protocol";
import type { BotConfig } from "./config.js";
import type {
  AppStoreLike,
  ApprovalControllerLike,
  AskUserControllerLike,
  BusyInputMode,
  DecideInbound,
  InboxRepoLike,
  ReadHistory,
  ReactionsRepoLike,
  SecretRequestControllerLike,
  SessionPoolLike,
  RoomHostLike,
} from "./contracts.js";
import { createChatDeliver } from "./chat-deliver.js";
import { createChatHistory, stopAskPeers as stopAskPeersWithDeps, stopTurn as stopTurnWithDeps } from "./chat-history.js";
import { createChatMedia } from "./chat-media.js";
import { createChatRecovery } from "./chat-recovery.js";

export type HandlerResult =
  | { ok: true; result: ResponseResult }
  | { ok: false; code: string; message: string };

export const INBOX_INTERRUPTED_NOTICE = "上一轮回复因服务重启被中断。";

export interface PendingInbound {
  text: string;
  inboxId?: string;
  clientId?: string;
  origin?: NonNullable<ChatMessage["origin"]>;
  fromBotId?: BotId;
  retain?: boolean;
  matched?: boolean;
}

export interface PendingSteer {
  messageId: string;
  text: string;
  clientId?: string;
}

interface ChatLog {
  debug(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface ChatDependencies {
  pool: SessionPoolLike;
  dataDir: string;
  readHistory: ReadHistory;
  inbox?: InboxRepoLike;
  store?: AppStoreLike;
  rooms?: RoomHostLike;
  reactions?: ReactionsRepoLike;
  botConfig: (botId: string) => BotConfig | BotConfigView | undefined;
  listBotConfigs: () => Array<BotConfig | BotConfigView>;
  modeFor: (botId: string) => BusyInputMode;
  listModels: () => ModelOption[];
  defaultModel: string;
  decideInbound: DecideInbound;
  chatReady?: (botId: string) => string | undefined;
  approvalGate?: ApprovalControllerLike;
  askUserGate?: AskUserControllerLike;
  secretGate?: SecretRequestControllerLike;
  abortAsks?: (botId: string) => string[];
  appendSessionNotice?: (input: { botId: string; text: string }) => void;
  broadcast: (event: ServerEvent) => void;
  broadcastError: (botId: string, error: unknown) => void;
  log: ChatLog;
  now: () => number;
  resetConversation: (botId: string) => Promise<void>;
  pendingInbound: Map<string, PendingInbound[]>;
  pendingSteers: Map<string, PendingSteer[]>;
  queueOf: <T>(map: Map<string, T[]>, botId: string) => T[];
  takeFirst: <T>(map: Map<string, T[]>, botId: string, match: (item: T) => boolean) => T | undefined;
}

export interface ChatHandlers {
  handleChatSend(request: Record<string, unknown>): Promise<HandlerResult>;
  deliverUserMessage(input: {
    botId: string;
    text: string;
    clientId?: string;
    channelMessageId?: string;
    attachments?: Attachment[];
    origin?: NonNullable<ChatMessage["origin"]>;
  }): Promise<HandlerResult>;
  handleChatAbort(request: Record<string, unknown>): Promise<HandlerResult>;
  handleChatHistory(request: Record<string, unknown>): HandlerResult;
  handleChatPreviews(): HandlerResult;
  handleChatCompact(request: Record<string, unknown>): Promise<HandlerResult>;
  handleChatReset(request: Record<string, unknown>): Promise<HandlerResult>;
  deliverBotMessage(input: { botId: BotId; text: string; fromBotId: BotId; attachments?: Attachment[] }): Promise<void>;
  noticeBot(botId: BotId, text: string): Promise<void>;
  recoverInbox(): Promise<void>;
  stopTurn(botId: string): void;
  stopAskPeers(botId: string, peers: readonly string[]): void;
  pendingInbound: Map<string, PendingInbound[]>;
  pendingSteers: Map<string, PendingSteer[]>;
  removePendingInbound(botId: string, input: PendingInbound): void;
}

export function createChatHandlers(deps: ChatDependencies): ChatHandlers {
  const media = createChatMedia(deps);
  const stopAskPeers = (botId: string, peers: readonly string[]): void => stopAskPeersWithDeps(deps, botId, peers);
  const stopTurn = (botId: string): void => stopTurnWithDeps(deps, botId);
  const deliver = createChatDeliver(deps, media, stopAskPeers);
  const history = createChatHistory(deps, stopTurn);
  const recoverInbox = createChatRecovery(
    deps,
    media,
    deliver.rememberPendingInbound,
    deliver.removePendingInbound,
  );

  return {
    handleChatSend: deliver.handleChatSend,
    deliverUserMessage: deliver.deliverUserMessage,
    handleChatAbort: history.handleChatAbort,
    handleChatHistory: history.handleChatHistory,
    handleChatPreviews: history.handleChatPreviews,
    handleChatCompact: history.handleChatCompact,
    handleChatReset: history.handleChatReset,
    deliverBotMessage: deliver.deliverBotMessage,
    noticeBot: deliver.noticeBot,
    recoverInbox,
    stopTurn,
    stopAskPeers,
    pendingInbound: deps.pendingInbound,
    pendingSteers: deps.pendingSteers,
    removePendingInbound: deliver.removePendingInbound,
  };
}
