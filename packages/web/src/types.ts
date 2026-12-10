import type {
  ApprovalId,
  AskId,
  Attachment,
  SecretRequestId,
  HandoverId,
  BotId,
  BotView,
  ChatMessage as ProtocolChatMessage,
  OpenCardRequest,
  ChatPreview,
  JobId,
  JobView,
  MessageId,
  PlanItem,
  RoomId,
  RoomView,
  SilentTurnSummary,
  ServerEvent,
  SubagentActivityView,
  ToolCallView,
  TurnState,
  WakeupView,
} from "@pibot/protocol";

export type MessageDelivery = "sending" | "queued" | "delivered" | "failed";

export type ChatMessage = Omit<ProtocolChatMessage, "delivery"> & {
  delivery?: MessageDelivery;
  /** Local send still awaits server confirmation; separate from waiting in the bot inbox. */
  sendPending?: boolean;
};

export type ConnectionStatus = "connecting" | "connected" | "disconnected" | "reconnecting";

export type ApprovalAnswer = "allow" | "allow-chat" | "deny";

export interface ApprovalItem {
  approvalId: ApprovalId;
  botId: BotId;
  /** the room whose turn opened the card; absent for a direct chat */
  roomId?: RoomId;
  command: string;
  reason: string;
  /** the card may offer "allow for this chat" */
  allowChat?: boolean;
  resolvedDecision?: "allow" | "deny" | "timeout" | "skipped" | undefined;
  resolvedAt?: number | undefined;
}

export interface AskItem {
  askId: AskId;
  botId: BotId;
  /** the room whose turn opened the card; absent for a direct chat */
  roomId?: RoomId;
  question: string;
  options: string[];
}

export interface SecretRequestItem {
  secretId: SecretRequestId;
  botId: BotId;
  /** the room whose turn opened the card; absent for a direct chat */
  roomId?: RoomId;
  keyName: string;
  reason?: string;
  decision?: "provided" | "cancelled" | "timeout" | "skipped";
}

/** A browser helper waiting for the owner to do one step on the browser screen. Direct chats only. */
export interface HandoverItem {
  handoverId: HandoverId;
  botId: BotId;
  instruction: string;
}

/** A helper run that has not finished; `steps` is counted here, from the step events this page saw. */
export interface SubagentItem extends SubagentActivityView {
  steps: number;
}

export interface SilentTurnItem {
  botId: BotId;
  reason: "wakeup" | "job";
  at: number;
  /** absent on events from older servers */
  summary?: SilentTurnSummary;
}

export type ConversationKey = `bot:${string}` | `room:${string}`;

export interface ConversationState {
  messages: ChatMessage[];
  tools: Record<string, ToolCallView>;
  streamingMessageId: MessageId | null;
  draft: string;
  historyLoaded: boolean;
  hasMoreHistory: boolean;
  /** an older page is being fetched; the list shows a line at its top */
  loadingEarlier: boolean;
  /** the rows come from this browser's saved snapshot; the server's newest page has not landed yet */
  cached?: boolean;
}

export type PresenceKind = "idle" | "received" | "thinking" | "working" | "replying" | "waiting";

/** What the bot is doing in one conversation. Keyed by ConversationKey. */
export interface Presence {
  kind: PresenceKind;
  /** working/waiting short phrase, or the live thinking phrase; at most 12 characters, no ellipsis */
  label?: string;
  botId?: BotId;
  since: number;
  /** optimistic received expires at this epoch ms */
  until?: number;
}

export interface ChatState {
  bots: BotView[];
  /** false until the first bots.list has arrived; the home screen waits for it instead of flashing empty */
  bootstrapped: boolean;
  activeBotId: BotId | null;
  /** Group chats (rooms) */
  rooms: RoomView[];
  activeRoomId: RoomId | null;
  /** Unified conversation state keyed by bot:<id> or room:<id> */
  conversations: Record<string, ConversationState>;
  /** One presence per conversation; room-scoped activity never writes the bot 1:1 key. */
  presence: Record<string, Presence>;
  /** Jobs keyed by botId -> jobId -> JobView */
  jobs: Record<BotId, Record<JobId, JobView>>;
  /** Approvals keyed by approvalId */
  approvals: Record<ApprovalId, ApprovalItem>;
  /** ask_user cards keyed by askId */
  asks: Record<AskId, AskItem>;
  /** Secret input cards keyed by secretId; values are never stored here. */
  secretRequests: Record<SecretRequestId, SecretRequestItem>;
  /** Open browser hand-over cards keyed by handoverId. */
  handovers: Record<HandoverId, HandoverItem>;
  /** Running helpers keyed by run id; read through useSubagentActivity. */
  subagents: Record<string, SubagentItem>;
  /** Silent turns keyed by botId */
  silentTurns: Record<BotId, SilentTurnItem[]>;
  /** Global connection status */
  connection: ConnectionStatus;
  /** Lightbox preview */
  lightboxUrl: string | null;
  lightboxUrls?: string[] | undefined;
  /** Mobile drawer open */
  sidebarOpen: boolean;
  /** Background activity drawer or section open */
  showSilentHistory: Record<BotId, boolean>;
  /** Busy compaction requested while running, waiting for the next step boundary */
  compactPending: Record<BotId, boolean>;
  /** Pinned task execution plans keyed by botId */
  plans: Record<BotId, PlanItem[] | null>;
  /** Pending wakeups keyed by botId */
  wakeups: Record<BotId, WakeupView[]>;
  /** Server's last-message line per conversation key, for chats whose history is not loaded */
  previews: Record<string, SidebarPreview>;
}

/** One sidebar line: the conversation's last message and when it was sent. */
export interface SidebarPreview {
  text: string;
  time: number;
}

export type LocalAction =
  | { type: "local.setBots"; bots: BotView[]; preserveIds?: string[] }
  | { type: "local.addCreatedBot"; bot: BotView }
  | { type: "local.selectBot"; botId: BotId }
  | { type: "local.setRooms"; rooms: RoomView[] }
  | { type: "rooms.list"; rooms: RoomView[] }
  | { type: "local.selectRoom"; roomId: RoomId }
  | { type: "local.setHistory"; botId: BotId; messages: ChatMessage[]; tools: ToolCallView[]; hasMore: boolean; plan?: PlanItem[]; pending?: ChatMessage[]; cards?: OpenCardRequest[] }
  | { type: "local.mergeHistory"; botId: BotId; messages: ChatMessage[]; tools: ToolCallView[]; hasMore: boolean; plan?: PlanItem[] }
  | { type: "local.setRoomHistory"; roomId: RoomId; messages: ChatMessage[]; tools: ToolCallView[]; hasMore: boolean; cards?: OpenCardRequest[] }
  | { type: "local.mergeRoomHistory"; roomId: RoomId; messages: ChatMessage[]; tools: ToolCallView[]; hasMore: boolean }
  /** a request for an older page started or finished; key is the conversation key */
  | { type: "local.earlierHistoryStart"; key: ConversationKey }
  | { type: "local.earlierHistoryEnd"; key: ConversationKey }
  | { type: "local.setConnectionStatus"; status: ConnectionStatus }
  | { type: "local.setPreviews"; previews: ChatPreview[] }
  | { type: "local.appendUserMessage"; botId: BotId; text: string; id?: string; clientId?: string; attachments?: Attachment[]; delivery?: MessageDelivery }
  | { type: "local.appendRoomUserMessage"; roomId: RoomId; text: string; id?: string; clientId?: string; attachments?: Attachment[]; delivery?: MessageDelivery }
  | { type: "local.updateMessageDelivery"; botId?: BotId; roomId?: RoomId; clientId?: string; messageId?: string; delivery: MessageDelivery }
  | { type: "local.setDraft"; botId: BotId; draft: string }
  | { type: "local.setRoomDraft"; roomId: RoomId; draft: string }
  | { type: "local.setLightbox"; url: string | null; urls?: string[] | undefined }
  | { type: "local.toggleSidebar"; open?: boolean }
  | { type: "local.toggleSilentHistory"; botId: BotId }
  | { type: "local.setCompactPending"; botId: BotId; pending: boolean }
  | { type: "local.setWakeups"; botId: BotId; wakeups: WakeupView[] }
  | { type: "local.setJobs"; botId: BotId; jobs: JobView[] }
  | { type: "local.setPlan"; botId: BotId; items: PlanItem[] | null }
  | { type: "local.appendNotice"; botId?: BotId; roomId?: RoomId; text: string }
  | { type: "local.dismissApproval"; approvalId: ApprovalId }
  | { type: "local.presenceReceived"; key: ConversationKey; botId?: BotId }
  | { type: "local.presenceExpire"; key: ConversationKey };

export type ChatAction = ServerEvent | LocalAction;
