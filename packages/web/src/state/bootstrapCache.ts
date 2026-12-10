import type { BotId, BotView, RoomId, RoomView, ToolCallView } from "@pibot/protocol";
import type { ChatMessage, ChatState, ConversationKey, ConversationState, SidebarPreview } from "../types.js";
import { initialChatState } from "./chatReducer.js";

const SNAPSHOT_KEY = "pibot.bootstrapSnapshot.v1";
const AUTH_ACTIVE_KEY = "pibot.authActive";
const LAST_BOT_KEY = "pibot.lastBot";
const MAX_CACHED_CONVERSATIONS = 3;
const MAX_CACHED_MESSAGES = 30;
const MAX_SNAPSHOT_CHARS = 240_000;

interface CachedConversation {
  messages: ChatMessage[];
  tools: Record<string, ToolCallView>;
  hasMoreHistory: boolean;
}

interface BootstrapSnapshotV1 {
  version: 1;
  savedAt: number;
  bots: BotView[];
  rooms: RoomView[];
  previews: Record<string, SidebarPreview>;
  conversations: Record<string, CachedConversation>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A reloaded tab cannot receive the old request's acknowledgement; keep its text retryable. */
function settleInterruptedSend(message: ChatMessage): ChatMessage {
  return message.sendPending === true || message.delivery === "sending"
    ? { ...message, delivery: "failed", sendPending: false }
    : message;
}

function latestTimestamp(key: string, conv: ConversationState | undefined, previews: Readonly<Record<string, SidebarPreview>>, bots: readonly BotView[]): number {
  const previewTime = previews[key]?.time ?? 0;
  const msgTime = conv && conv.messages.length > 0 ? conv.messages[conv.messages.length - 1]!.createdAt : 0;
  const botTime = key.startsWith("bot:")
    ? (bots.find((b) => `bot:${b.id}` === key)?.lastMessageAt ?? 0)
    : 0;
  return Math.max(previewTime, msgTime, botTime);
}

function pickConversations(state: ChatState, maxMessages: number): Record<string, CachedConversation> {
  const priorityKeys: string[] = [];
  if (state.activeRoomId) priorityKeys.push(`room:${state.activeRoomId}`);
  else if (state.activeBotId) priorityKeys.push(`bot:${state.activeBotId}`);

  try {
    const lastBot = localStorage.getItem(LAST_BOT_KEY);
    if (lastBot) priorityKeys.push(`bot:${lastBot}`);
  } catch {
    // Ignore storage access errors.
  }

  const loadedEntries = Object.entries(state.conversations)
    .filter(([, conv]) => conv.historyLoaded)
    .sort(([aKey, aConv], [bKey, bConv]) => {
      const aPri = priorityKeys.indexOf(aKey);
      const bPri = priorityKeys.indexOf(bKey);
      if (aPri !== -1 || bPri !== -1) {
        if (aPri === -1) return 1;
        if (bPri === -1) return -1;
        return aPri - bPri;
      }
      return latestTimestamp(bKey, bConv, state.previews, state.bots) - latestTimestamp(aKey, aConv, state.previews, state.bots);
    })
    .slice(0, MAX_CACHED_CONVERSATIONS);

  const out: Record<string, CachedConversation> = {};
  for (const [key, conv] of loadedEntries) {
    // A partial reply is not restorable; unconfirmed sends keep their content for retry.
    const confirmed = conv.messages.filter((m) => m.id !== conv.streamingMessageId);
    const tail = maxMessages > 0 ? confirmed.slice(-maxMessages).map(settleInterruptedSend) : [];
    const keptIds = new Set(tail.map((m) => m.id));
    const tools: Record<string, ToolCallView> = {};
    for (const [toolId, tool] of Object.entries(conv.tools)) {
      if (keptIds.has(tool.messageId)) {
        tools[toolId] = tool;
      }
    }
    out[key] = {
      messages: tail,
      tools,
      hasMoreHistory: conv.hasMoreHistory || confirmed.length > tail.length,
    };
  }
  return out;
}

export function clearBootstrapSnapshot(): void {
  try {
    localStorage.removeItem(SNAPSHOT_KEY);
  } catch {
    // Ignore private mode / storage errors.
  }
}

export function saveBootstrapSnapshot(state: ChatState): void {
  if (typeof window === "undefined" || !state.bootstrapped) return;
  try {
    if (localStorage.getItem(AUTH_ACTIVE_KEY) !== "1") return;

    const bots = state.bots.map((bot) => ({ ...bot, state: "idle" as const, activity: null }));
    const rooms = state.rooms.map((room) => ({ ...room, speakingBotIds: [], queue: [] }));
    const base = {
      version: 1 as const,
      savedAt: Date.now(),
      bots,
      rooms,
      previews: state.previews,
    };

    const messageCaps = [MAX_CACHED_MESSAGES, 15, 0];
    for (const cap of messageCaps) {
      const payload: BootstrapSnapshotV1 = {
        ...base,
        conversations: cap === 0 ? {} : pickConversations(state, cap),
      };
      const serialized = JSON.stringify(payload);
      if (serialized.length <= MAX_SNAPSHOT_CHARS || cap === 0) {
        localStorage.setItem(SNAPSHOT_KEY, serialized);
        return;
      }
    }
  } catch {
    // Ignore QuotaExceededError or private mode errors.
  }
}

export function loadBootstrapSnapshot(
  seed: { activeBotId?: BotId; activeRoomId?: RoomId; sidebarOpen?: boolean },
): ChatState | null {
  if (typeof window === "undefined") return null;
  try {
    if (localStorage.getItem(AUTH_ACTIVE_KEY) !== "1") return null;
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.version !== 1) return null;
    if (!Array.isArray(parsed.bots) || !Array.isArray(parsed.rooms)) return null;

    const bots = (parsed.bots as BotView[]).map((bot) => ({
      ...bot,
      state: "idle" as const,
      activity: null,
    }));
    const rooms = (parsed.rooms as RoomView[]).map((room) => ({
      ...room,
      speakingBotIds: [],
      queue: [],
    }));
    const previews = isPlainObject(parsed.previews)
      ? (parsed.previews as Record<string, SidebarPreview>)
      : {};

    const conversations: Record<string, ConversationState> = {};
    if (isPlainObject(parsed.conversations)) {
      for (const [key, conv] of Object.entries(parsed.conversations)) {
        if (!isPlainObject(conv) || !Array.isArray(conv.messages)) continue;
        const tools = isPlainObject(conv.tools) ? (conv.tools as Record<string, ToolCallView>) : {};
        conversations[key as ConversationKey] = {
          messages: (conv.messages as ChatMessage[]).map(settleInterruptedSend),
          tools,
          streamingMessageId: null,
          draft: "",
          historyLoaded: true,
          hasMoreHistory: conv.hasMoreHistory === true,
          loadingEarlier: false,
          cached: true,
        };
      }
    }

    const unknownSeedTarget =
      (seed.activeBotId !== undefined && !bots.some((b) => b.id === seed.activeBotId)) ||
      (seed.activeRoomId !== undefined && !rooms.some((r) => r.id === seed.activeRoomId));

    const hasList = bots.length > 0 || rooms.length > 0;
    return {
      ...initialChatState,
      ...seed,
      bots,
      rooms,
      previews,
      conversations,
      bootstrapped: hasList && !unknownSeedTarget,
    };
  } catch {
    return null;
  }
}
