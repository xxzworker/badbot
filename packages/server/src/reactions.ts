import { REACTION_EMOJIS, type BotConfigView, type ChatMessage, type ServerEvent } from "@pibot/protocol";
import type { BotConfig } from "./config.js";
import type {
  ReactionsRepoLike,
  ReadHistory,
  RoomHostLike,
  SessionPoolLike,
} from "./contracts.js";
import { describeError, stringField } from "./errors.js";
import { roomFailure } from "./routes-rooms.js";
import type { HandlerResult } from "./chat.js";

const REACTION_EXCERPT_CHARS = 40;

/** The note a bot gets when the owner reacts to one of its messages; it never starts a turn. */
export function reactionNoteText(text: string, emoji: string, roomName?: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const excerpt = flat.slice(0, REACTION_EXCERPT_CHARS);
  const quote = excerpt === "" ? "" : `「${excerpt}${flat.length > REACTION_EXCERPT_CHARS ? "…" : ""}」`;
  // A room message's note lands in the bot's private chat, so say which room it was in.
  const where = roomName === undefined ? "" : `在群「${roomName}」里`;
  return `[表情回应] 用户${where}对你的消息${quote}点了 ${emoji}。通常不用回复，有用就照做。`;
}

interface ReactionLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface ReactionDependencies {
  rooms?: RoomHostLike;
  reactions?: ReactionsRepoLike;
  pool: SessionPoolLike;
  botConfig: (botId: string) => BotConfig | BotConfigView | undefined;
  readHistory: ReadHistory;
  dataDir: string;
  broadcast: (event: ServerEvent) => void;
  leaveNote?: (botId: string, text: string) => Promise<void>;
  log: ReactionLog;
}

export interface ReactionHandlers {
  handleMessageReact(request: Record<string, unknown>): Promise<HandlerResult>;
}

export function createReactionHandlers(deps: ReactionDependencies): ReactionHandlers {
  async function handleMessageReact(request: Record<string, unknown>): Promise<HandlerResult> {
    const botId = stringField(request, "botId");
    const roomId = stringField(request, "roomId");
    const messageId = stringField(request, "messageId");
    const emoji = stringField(request, "emoji");
    if (botId === undefined && roomId === undefined) {
      return { ok: false, code: "bad_request", message: "message.react 需要 botId 或 roomId" };
    }
    if (botId !== undefined && roomId !== undefined) {
      return { ok: false, code: "bad_request", message: "message.react 的 botId 与 roomId 只能有一个" };
    }
    if (messageId === undefined || emoji === undefined) {
      return { ok: false, code: "bad_request", message: "message.react 需要 messageId 与 emoji" };
    }
    if (!(REACTION_EMOJIS as readonly string[]).includes(emoji)) {
      return { ok: false, code: "bad_request", message: `不支持的表情：${emoji}` };
    }
    if (deps.reactions === undefined) {
      return { ok: false, code: "internal", message: "表情存储未启用" };
    }
    if (botId !== undefined) {
      if (deps.botConfig(botId) === undefined) {
        return { ok: false, code: "not_found", message: `未知 bot：${botId}` };
      }
    } else if (deps.rooms?.view(roomId ?? "") === undefined) {
      return { ok: false, code: "not_found", message: `未知群聊：${roomId ?? ""}` };
    }
    const scope = botId !== undefined ? { botId } : { roomId: roomId ?? "" };
    // A message reacted to right after it streamed still has its live id; store the reaction
    // under the transcript entry id that history will show after a reload.
    const storedId =
      botId === undefined ? messageId : (deps.pool.get(botId)?.session.persistedMessageId?.(messageId) ?? messageId);
    const reactions = deps.reactions.toggle({ ...scope, messageId: storedId }, emoji);
    for (const id of new Set([messageId, storedId])) {
      deps.broadcast({ type: "message.reactions", ...scope, messageId: id, reactions });
    }
    // Removing a reaction is not news for the bot; only the added emoji gets a note.
    if (!reactions.some((reaction) => reaction.emoji === emoji)) {
      return { ok: true, result: { type: "ack" } };
    }
    const reacted = reactedMessage(deps, scope, storedId);
    if (reacted === undefined || reacted.role !== "assistant" || reacted.botId === "") {
      return { ok: true, result: { type: "ack" } };
    }
    const targetBotId = reacted.botId;
    if (deps.leaveNote !== undefined) {
      const roomName = roomId === undefined ? undefined : deps.rooms?.view(roomId)?.name;
      void deps.leaveNote(targetBotId, reactionNoteText(reacted.text, emoji, roomName)).catch((error: unknown) => {
        deps.log.warn({ err: describeError(error), botId: targetBotId }, "reaction note failed");
      });
    }
    return { ok: true, result: { type: "ack" } };
  }

  return { handleMessageReact };
}

/** The message the owner reacted to, from the same source the chat history uses. */
function reactedMessage(
  deps: ReactionDependencies,
  scope: { botId?: string; roomId?: string },
  messageId: string,
): ChatMessage | undefined {
  try {
    const messages =
      scope.botId !== undefined
        ? deps.readHistory({ botId: scope.botId, dataDir: deps.dataDir, limit: 200 }).messages
        : deps.rooms?.history(scope.roomId ?? "", { limit: 200 }).messages ?? [];
    return messages.find((message) => message.id === messageId);
  } catch (error) {
    deps.log.warn({ err: describeError(error), messageId }, "reacted message lookup failed");
    return undefined;
  }
}
