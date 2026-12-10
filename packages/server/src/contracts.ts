import type { HistoryBefore } from "@pibot/protocol";
/** Server-facing adapters for the contracts owned by @pibot/core. */
import type {
  ApiTokenRecord as CoreApiTokenRecord,
  ApiTokensRepo as CoreApiTokensRepo,
  AssistantUsage as CoreAssistantUsage,
  AuthSessionRecord as CoreAuthSessionRecord,
  BotSession as CoreBotSession,
  BusyState as CoreBusyState,
  HistoryPage as CoreHistoryPage,
  HistoryQuery as CoreHistoryQuery,
  InboxMessage as CoreInboxMessage,
  InboxRepo as CoreInboxRepo,
  InboundAction as CoreInboundAction,
  InboundDecision as CoreInboundDecision,
  InboundKind as CoreInboundKind,
  MemoriesRepo as CoreMemoriesRepo,
  NewMemory as CoreNewMemory,
  OwnerRecord as CoreOwnerRecord,
  OwnerRepo as CoreOwnerRepo,
  PooledBot as CorePooledBot,
  UsageRepo as CoreUsageRepo,
  decideInbound as coreDecideInbound,
} from "@pibot/core";

import type {
  Attachment,
  BotConfigView,
  BotId,
  BusyInputMode,
  ChatMessage,
  CreateRoomRequest,
  CreateWakeupRequest,
  MemoryListResult,
  MemoryScope,
  MemoryView,
  SearchHit,
  RoomConfigView,
  RoomView,
  ServerEvent,
  ToolCallView,
  UpdateRoomRequest,
  UpdateWakeupRequest,
  UsageRow,
  WakeupView,
  JobView,
  McpServerInput,
  McpServerView,
  HostView,
  SkillView,
  SkillDetailResult,
  MessageReaction,
} from "@pibot/protocol";

export type { BusyInputMode };

export type InboundKind = CoreInboundKind;

export type BusyState = CoreBusyState;

export type InboundAction = CoreInboundAction;

export type InboundDecision = CoreInboundDecision;

export type DecideInbound = typeof coreDecideInbound;

/** Mirrors pi-ai ImageContent; kept here so the server does not import pi-ai. */
export interface PromptImage {
  type: "image";
  data: string;
  mimeType: string;
}

export type BotSessionLike = Omit<CoreBotSession, "compacting" | "getPlan" | "getActivity" | "getContextUsage" | "compact" | "setModel">
  & {
    readonly compacting?: CoreBotSession["compacting"];
    compact?: CoreBotSession["compact"];
    getPlan?: CoreBotSession["getPlan"];
    getActivity?: CoreBotSession["getActivity"];
    getContextUsage?: CoreBotSession["getContextUsage"];
    setModel?: CoreBotSession["setModel"];
  };

export interface BotRuntimeLike extends Omit<CorePooledBot, "session"> {
  readonly session: BotSessionLike;
}

export interface SessionPoolLike {
  get(botId: BotId): BotRuntimeLike | undefined;
  ids?(): string[];
  getOrCreate(botId: BotId): Promise<BotRuntimeLike>;
  subscribe(listener: (botId: BotId, event: ServerEvent) => void): () => void;
  dispose(botId: BotId): Promise<void>;
  disposeAll(): Promise<void>;
}

export type InboxStatus = CoreInboxMessage["status"];

/** Mirrors @pibot/core InboxMessage; one row per inbound direct-chat user message. */
export type InboxMessageLike = CoreInboxMessage;

/** Mirrors @pibot/core InboxRepo (packages/core/src/store/inbox-repo.ts). */
export interface InboxRepoLike {
  claimChannelMessage?(input: Parameters<InboxRepoLike["create"]>[0] & { channelMessageId: string }): InboxMessageLike | undefined;
  claimReceipt?(channelMessageId: string): boolean;
  create(input: {
    id: string;
    botId: string;
    text: string;
    attachments?: Attachment[];
    clientId?: string | null;
    origin?: string | null;
    status?: InboxStatus;
    createdAt?: number;
  }): InboxMessageLike;
  listQueued(botId: string): InboxMessageLike[];
  listByBot?(botId: string): InboxMessageLike[];
  listByStatus?(botId: string, status: InboxStatus): InboxMessageLike[];
  /** Bots with at least one row in the given status. */
  botsWithStatus(status: InboxStatus): string[];
  setStatus(id: string, status: InboxStatus, updatedAt?: number): boolean;
  interruptRunning(updatedAt?: number): string[];
  settleRunning(botId: string, status: "done" | "failed", updatedAt?: number): number;
  pruneSettled(before: number): number;
}

export type HistoryPage = CoreHistoryPage;

export interface WakeupService {
  list(botId: string): Promise<WakeupView[]>;
  cancel(botId: string, wakeupId: string): Promise<boolean>;
  create(botId: string, input: CreateWakeupRequest): Promise<WakeupView>;
  /** undefined when the id is unknown or no longer pending. */
  update(
    botId: string,
    wakeupId: string,
    input: UpdateWakeupRequest,
  ): Promise<WakeupView | undefined>;
  /** Inject the note now without moving dueAt. Throws HttpError when missing. */
  test(botId: string, wakeupId: string): Promise<WakeupView>;
}

export interface JobsRepoLike {
  listByBot(botId: string): Array<{
    id: string;
    botId: string;
    kind: string;
    title: string;
    status: JobView["status"];
    startedAt: number | null;
    endedAt: number | null;
  }>;
  get(id: string): {
    id: string;
    botId: string;
    kind: string;
    title: string;
    status: JobView["status"];
    startedAt: number | null;
    endedAt: number | null;
  } | undefined;
}

export interface ApprovalControllerLike {
  ensure(botId: string, command: string, reason?: string): Promise<void>;
  ensureAlways?(botId: string, command: string, reason: string): Promise<void>;
  resolve(id: string, decision: "allow" | "allow-chat" | "deny"): boolean;
  /** The bot's chat was reset: drop its "allow for this chat". */
  forget?(botId: string): void;
  /** Expire a bot's open cards without running them (new owner message, stop).
   *  "private": the owner wrote in the private chat, so a card the group is waiting on stays open. */
  skipPending?(botId: string, scope?: "all" | "private"): number;
  /** The owner wrote in this group, or it was reset: its cards expire. */
  skipRoom?(roomId: string): number;
  /** Open cards as the events that opened them, for history. */
  openRequests?(): Array<Extract<ServerEvent, { type: "approval.request" }>>;
  recoverAfterRestart(): number;
}

/** How an owner card ended, for history to show it on the card's tool row. */
export interface OwnerCardStateLike {
  status: "open" | "answered" | "skipped" | "provided" | "cancelled";
  answer?: string;
}

export interface AskUserControllerLike {
  open(input: { botId: string; askId: string; question: string; options: readonly string[] }): void;
  resolve(id: string, answer: string): boolean;
  /** The owner wrote in the bot's chat (or reset it): its open questions are void. */
  skipPending?(botId: string, scope?: "all" | "private"): number;
  skipRoom?(roomId: string): number;
  openRequests?(): Array<Extract<ServerEvent, { type: "ask.request" }>>;
  card?(id: string): OwnerCardStateLike | undefined;
}

export interface SecretRequestControllerLike {
  open(input: { botId: string; secretId: string; keyName: string; reason?: string; site?: string }): void;
  resolve(id: string, options: { decision?: "provided" | "cancelled"; value?: string }): Promise<boolean> | boolean;
  /** The chat was reset: its open cards go. A new message leaves a secret card open. */
  skipPending?(botId: string, scope?: "all" | "private"): number;
  skipRoom?(roomId: string): number;
  openRequests?(): Array<Extract<ServerEvent, { type: "secret.request" }>>;
  card?(id: string): OwnerCardStateLike | undefined;
}

export interface JobRuntimeLike {
  recoverAfterRestart(): number;
  listUnknown?(): JobView[];
  activeJobs(botId: string): number;
  list(botId: string): JobView[];
  get(id: string): JobView | undefined;
  log(id: string, tail?: number): Promise<string>;
  stop(id: string, reason?: string): boolean;
}

export type HistoryQueryLike = CoreHistoryQuery;

export type ReadHistory = (query: HistoryQueryLike) => HistoryPage;

export type OwnerRecord = CoreOwnerRecord;

export interface OwnerRepoLike extends Pick<CoreOwnerRepo, "get" | "create" | "updateProfile" | "setPasswordHash" | "setTotp" | "setTotpLastUsedStep"> {
  get(): OwnerRecord | undefined;
  create(input: {
    passwordHash: string;
    displayName: string;
    avatar?: string | null;
    preferencesJson: string;
    createdAt?: number;
  }): OwnerRecord;
  updateProfile(patch: {
    displayName?: string;
    avatar?: string | null;
    preferencesJson?: string;
  }): OwnerRecord | undefined;
  setPasswordHash(passwordHash: string): boolean;
  setTotp(secret: string | null, lastUsedStep?: number | null): boolean;
  setTotpLastUsedStep(step: number): boolean;
}

export type AuthSessionRecord = CoreAuthSessionRecord;

export interface AuthSessionsRepoLike {
  create(input: {
    id: string;
    tokenHash: string;
    label: string;
    createdAt?: number;
    lastSeenAt?: number;
    expiresAt: number;
    ip?: string | null;
  }): AuthSessionRecord;
  get(id: string): AuthSessionRecord | undefined;
  getByTokenHash(tokenHash: string): AuthSessionRecord | undefined;
  listLive(now: number): AuthSessionRecord[];
  touch(id: string, lastSeenAt: number, expiresAt: number, ip?: string | null): boolean;
  delete(id: string): boolean;
  deleteOthers(keepId: string): number;
  deleteExpired?(now: number): number;
}

export type ApiTokenRecord = CoreApiTokenRecord;

export interface ApiTokensRepoLike extends Pick<CoreApiTokensRepo, "create" | "get" | "getByTokenHash" | "list" | "delete" | "touchLastUsed"> {
  create(input: {
    id: string;
    tokenHash: string;
    label: string;
    prefix: string;
    createdAt?: number;
  }): ApiTokenRecord;
  get(id: string): ApiTokenRecord | undefined;
  getByTokenHash(tokenHash: string): ApiTokenRecord | undefined;
  list(): ApiTokenRecord[];
  delete(id: string): boolean;
  touchLastUsed(id: string, at: number): boolean;
}

export interface BotsRepoLike {
  count(): number;
  list(): BotConfigView[];
  get(id: string): BotConfigView | undefined;
  create(input: {
    id: string;
    name: string;
    avatar?: string | null;
    persona?: string;
    model?: string;
    contextBudgetTokens?: number | null;
    thinkingLevel?: BotConfigView["thinkingLevel"];
    busyMode?: BusyInputMode;
    quietHours?: BotConfigView["quietHours"];
    capabilities?: Partial<BotConfigView["capabilities"]>;
    machine?: string | null;
    createdAt?: number;
    updatedAt?: number;
  }): BotConfigView;
  update(id: string, patch: Partial<Omit<BotConfigView, "id" | "createdAt">>): BotConfigView | undefined;
  delete(id: string): boolean;
  seedDefault?(now?: number, model?: string): BotConfigView | undefined;
}

export interface HostsRepoLike {
  list(): Array<HostView>;
  get(id: string): HostView | undefined;
  create(input: {
    id: string;
    name: string;
    host: string;
    port?: number;
    user: string;
    dir?: string;
    hasOwnKey?: boolean;
    via?: string;
  }): HostView;
  update(id: string, patch: {
    name?: string;
    host?: string;
    port?: number;
    user?: string;
    dir?: string;
    hasOwnKey?: boolean;
    status?: HostView["status"];
    error?: string | null;
    fingerprint?: string | null;
    lastCheckedAt?: number | null;
    profile?: HostView["profile"] | null;
    loginPath?: string | null;
    via?: string | null;
  }): HostView | undefined;
  delete(id: string): boolean;
}

export interface SettingsRepoLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface UsageRepoLike extends Pick<CoreUsageRepo, "add" | "listSince"> {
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
  }): UsageRow;
  listSince(fromDate: string): UsageRow[];
}

export type NewMemoryLike = CoreNewMemory;

export interface MemoriesRepoLike
  extends Pick<CoreMemoriesRepo, "list" | "get" | "create" | "update" | "delete" | "usage" | "saveNotes"> {
  list(botId?: string): MemoryView[];
  get(id: string): MemoryView | undefined;
  create(input: NewMemoryLike): MemoryView;
  update(id: string, text: string, updatedAt?: number): MemoryView | undefined;
  delete(id: string): boolean;
  usage(): MemoryListResult["usage"];
  saveNotes(scope: MemoryScope, botId: string | null, remove: readonly string[], add: readonly string[], now?: number): void;
}

export interface SearchIndexLike {
  search(query: string, options?: { botId?: string; chat?: { botId: string } | { roomId: string }; limit?: number }): SearchHit[];
  /** last live message of a direct chat or room, already cut to sidebar text */
  preview(scope: { botId: string } | { roomId: string }): { text: string; at: number } | undefined;
}

export interface AppStoreLike {
  owner: OwnerRepoLike;
  sessions: AuthSessionsRepoLike;
  tokens: ApiTokensRepoLike;
  bots: BotsRepoLike;
  hosts?: HostsRepoLike;
  settings: SettingsRepoLike;
  usage: UsageRepoLike;
  /** Wired by main.ts once MemoriesRepo exists in core. */
  memories?: MemoriesRepoLike;
  /** Wired by main.ts once SearchIndex exists in core. */
  search?: SearchIndexLike;
  /** Wired by main.ts for the M1.7 background shell runtime. */
  jobs?: JobsRepoLike;
}

export type AssistantUsageLike = CoreAssistantUsage;

/** Mirrors @pibot/core RoomRuntime; kept here so the server typechecks without core dist. */
export interface McpHostLike {
  list(): McpServerView[];
  create(input: McpServerInput): Promise<McpServerView>;
  update(name: string, input: McpServerInput): Promise<McpServerView>;
  delete(name: string): Promise<void>;
  restart(name: string): Promise<McpServerView>;
}

export interface ReactionsRepoLike {
  /** Add or remove the owner's reaction; returns the message's reactions afterwards. */
  toggle(
    target: { botId?: string; roomId?: string; messageId: string },
    emoji: string,
  ): MessageReaction[];
  /** Add a bot's reaction; the same emoji twice is a no-op. */
  add(
    target: { botId?: string; roomId?: string; messageId: string },
    emoji: string,
    userId: string,
  ): MessageReaction[];
  /** Copy messages with their stored reactions filled in. */
  attach(
    messages: readonly ChatMessage[],
    scope: { botId?: string; roomId?: string },
  ): ChatMessage[];
}

export interface RoomHostLike {
  listViews(): RoomView[];
  listConfigs(): RoomConfigView[];
  view(roomId: string): RoomView | undefined;
  /** The room message a member's running turn replies to (its `react` target). */
  replyTarget(roomId: string, botId: string): string | undefined;
  history(
    roomId: string,
    query?: { before?: HistoryBefore; limit?: number },
  ): { messages: ChatMessage[]; tools: ToolCallView[]; hasMore: boolean };
  /** Post the owner's message and start its round; resolves once the message is in the room. */
  post(input: {
    roomId: string;
    text: string;
    clientId?: string;
    attachments?: Attachment[];
  }): Promise<void>;
  /**
   * Hidden note for one member's next turn. It spends relay budget unless `reopen` is set
   * (job and wakeup results), which reopens a paused room.
   */
  followUp(roomId: string, botId: string, text: string, options?: { reopen?: boolean; completedJobId?: string }): Promise<void>;
  /** Post a bot bubble into the room without starting a turn (message_room). */
  postFromBot(roomId: string, botId: string, text: string, attachments?: Attachment[]): void;
  abort(roomId: string): Promise<void>;
  create(input: CreateRoomRequest): RoomConfigView;
  update(id: string, patch: UpdateRoomRequest): RoomConfigView;
  delete(id: string): Promise<void>;
  reset(id: string): Promise<void>;
  assertBotDeletable(botId: string): void;
  removeBot(botId: string): Promise<void>;
  /** Reload queue/speaker from SQLite after a process start. */
  restore(): Promise<void>;
  /** Shutdown begins: cut-off turns stay in the saved state so restore() resumes them. */
  stop(): void;
}

/** Bot-written skills in the workspace (see @pibot/core skills.ts). */
export interface SkillsAccess {
  list(): SkillView[];
  /** One skill's SKILL.md, workspace first; null when neither directory has it. */
  read(name: string): SkillDetailResult | null;
  remove(name: string): boolean;
}
