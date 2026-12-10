import { messageIdentityOf } from "./message-identity.js";
import { messagesBefore } from "./history-page.js";
import type { HistoryBefore } from "@pibot/protocol";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { parseSessionEntries, SessionManager, type FileEntry } from "@earendil-works/pi-coding-agent";
import { isAttachmentKind, isSilentReply, toolClassOf, type Attachment, type BotId, type ChatMessage, type PlanItem, type ToolCallView } from "@pibot/protocol";
import {
  assistantMessageText,
  assistantThinkingText,
  attachmentsFromToolResult,
  mergeAttachments,
  pictureField,
  summarizeToolCall,
  stripImagePlaceholders,
  toolIntentFromArgs,
  toolResultText,
  truncateToolOutput,
} from "./events.js";
import { sessionFilePath } from "./paths.js";
import { applyPlanItems, isPlanOpen, parsePlanArgs, planMergeOf, PLAN_STALE_USER_TURNS } from "./plan.js";
import { stripSteerPrefix } from "./steer.js";
import { laneOf, laneOrigin } from "./session-events.js";
import { isRoomPromptText } from "./rooms/prompt.js";
import { isAskFollowUp, isAskSuccessReplyBody, isBotInboundText } from "./follow-up.js";
import { isJobFollowUp, isWakeupFollowUp } from "./wakeup-format.js";
import {
  messageUserBubbleId,
  messageUserTextFromArgs,
  MESSAGE_USER_TOOL_NAME,
} from "./tools/message-user.js";
import { MESSAGE_ROOM_TOOL_NAME } from "./tools/message-room.js";
import { isCardAnswerText, isOpenCardResult } from "./tools/owner-card.js";
import { ASK_BOT_TOOL_NAME } from "./asks/runtime.js";
import { askBotArgsFrom, askOutBubbleId } from "./asks/display.js";

/**
 * Read a bot's chat history back from pi's JSONL session file.
 *
 * The file is an append-only tree; the UI shows the current branch in linear
 * order. Reading uses pi's SessionManager so the format (and any migration)
 * stays owned by pi, and a restart replays exactly what the model saw.
 */

/** Stable divider id shared by the live context.compacted event and history. */
export function compactionDividerId(firstKeptEntryId: string): string {
  return `compacted-${firstKeptEntryId}`;
}

/** Divider text for a compaction entry; matches the web's live divider wording. */
function compactionDividerText(tokensBefore: number): string {
  if (!Number.isFinite(tokensBefore) || tokensBefore <= 0) return "以上内容已压缩，bot 仍记得要点";
  const k = tokensBefore >= 1000
    ? `${(tokensBefore / 1000).toFixed(tokensBefore >= 10_000 ? 0 : 1)}k`
    : String(Math.round(tokensBefore));
  return `上下文已压缩：压缩前约 ${k} tokens`;
}

export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 200;

/** User turns we stuffed into the session for the bot, not something the owner typed. */
export function isHiddenPrivateUserText(text: string): boolean {
  // Every prompt reaches the session file with the date stamp in front, so check the bare text.
  const bare = stripSteerPrefix(text);
  return isRoomPromptText(text) || isJobFollowUp(bare) || isWakeupFollowUp(bare) || isCardAnswerText(bare);
}

/**
 * Custom session entry used for visible system notices (M1.9 restart notice).
 *
 * A plain custom entry is persisted like any other transcript entry but does
 * NOT participate in the model context and never starts a turn, which is
 * exactly what a "your last reply was interrupted" note needs.
 */
export const SESSION_NOTICE_CUSTOM_TYPE = "pibot.notice";

/**
 * The note a run ends with when it hits the step limit. It is a custom entry so
 * it never enters the model context, and history renders it as an assistant
 * message so a reload still shows how the turn ended.
 */
export const STEP_LIMIT_CUSTOM_TYPE = "pibot.step_limit";

/** Runtime fallback when a never-silent follow-up got NO_REPLY; history shows it as assistant text. */
export const FALLBACK_REPLY_CUSTOM_TYPE = "pibot.fallback_reply";

/** Server opener before a private-chat run's first tool calls; history shows it as assistant text. */
export const OPENER_CUSTOM_TYPE = "pibot.opener";

/**
 * The stored media behind the images of the user message that follows this entry. pi keeps
 * only a resized base64 copy for the model; the bubble shows the original from /media, live
 * and after a reload. Written just before pi persists that user message (see session-runtime).
 */
export const USER_ATTACHMENTS_CUSTOM_TYPE = "pibot.user_attachments";

/**
 * A priority=false ask_bot note on the target's session (sendCustomMessage, in context,
 * hidden in the TUI and in the web history).
 */
export const ASK_NOTE_CUSTOM_TYPE = "pibot.ask_note";

/**
 * The owner reacted to one of the bot's messages. It reaches the model as a user note but
 * stays out of the chat: it is a light acknowledgement, not a turn, and never a bubble.
 */
export const REACTION_NOTE_CUSTOM_TYPE = "pibot.reaction_note";

/** Attachments saved in a USER_ATTACHMENTS_CUSTOM_TYPE entry; undefined when malformed. */
export function userAttachmentsOf(data: unknown): Attachment[] | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const list = (data as { attachments?: unknown }).attachments;
  if (!Array.isArray(list)) return undefined;
  const attachments: Attachment[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const { kind, url, name, mimeType, size } = item as Record<string, unknown>;
    if (!isAttachmentKind(kind) || typeof url !== "string") continue;
    attachments.push({
      kind,
      url,
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof mimeType === "string" ? { mimeType } : {}),
      ...(typeof size === "number" && Number.isFinite(size) && size >= 0 ? { size } : {}),
    });
  }
  return attachments.length > 0 ? attachments : undefined;
}

export interface SessionNoticeInput {
  botId: BotId;
  dataDir: string;
  text: string;
}

function noticeText(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const text = (data as { text?: unknown }).text;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/**
 * Append a system notice to a bot's transcript. Returns the entry id, or
 * undefined when the bot has no session file yet (nothing to annotate).
 */
export function appendSessionNotice(input: SessionNoticeInput): string | undefined {
  const file = sessionFilePath(input.dataDir, input.botId);
  if (!existsSync(file)) return undefined;
  const manager = SessionManager.open(file);
  return manager.appendCustomEntry(SESSION_NOTICE_CUSTOM_TYPE, { text: input.text });
}

export interface HistoryQuery {
  botId: BotId;
  dataDir: string;
  /** Return entries preceding this cursor (or strictly older than a legacy timestamp). */
  before?: HistoryBefore;
  /** Page size. Default 50, clamped to 1..200. */
  limit?: number;
  /** The bot is mid-turn: a tool call without a result is still running, not abandoned. */
  turnLive?: boolean;
}

export interface HistoryPage {
  messages: ChatMessage[];
  tools: ToolCallView[];
  hasMore: boolean;
  /** Latest plan of the conversation; only set on the newest page. */
  plan?: PlanItem[];
  /**
   * The session file exists but holds nothing readable (no valid pibot session
   * header). `messages` is empty and callers may say so instead of failing.
   */
  corrupted?: boolean;
}

interface HistorySnapshot {
  messages: ChatMessage[];
  tools: ToolCallView[];
  plan?: PlanItem[];
  corrupted?: boolean;
}

interface CachedHistory {
  size: number;
  mtimeMs: number;
  snapshot: HistorySnapshot;
}

const MAX_CACHED_BOTS = 20;
const historyCache = new Map<string, CachedHistory>();

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_HISTORY_LIMIT;
  return Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.trunc(limit)));
}

function timestampOf(message: { timestamp?: number }, fallbackIso: string): number {
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) return message.timestamp;
  const parsed = Date.parse(fallbackIso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function textOfUserMessage(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return stripImagePlaceholders(content);
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return stripImagePlaceholders(parts.join("\n"));
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

function statusOfToolResult(isError: boolean, output: string): ToolCallView["status"] {
  if (!isError) return "ok";
  return /aborted|cancelled|canceled|被中断/i.test(output) ? "cancelled" : "error";
}

interface SessionRead {
  entries: FileEntry[];
  /** Non-empty lines that did not parse as a session entry. */
  skippedLines: number;
  /** The file has bytes but no usable pibot session header. */
  unreadable: boolean;
}

/**
 * Read a session file without writing to it.
 *
 * pi's own loader skips malformed lines but also "repairs" a torn final line by
 * appending a newline, so on a read-only volume the whole read fails with EACCES
 * and one damaged tail used to take the chat down with it. History is a read: a
 * torn tail is simply skipped here, and only the next real append repairs the file.
 */
function readSessionForHistory(file: string): SessionRead {
  const content = readFileSync(file, "utf8");
  const entries = parseSessionEntries(content);
  const lines = content.split("\n").filter((line) => line.trim() !== "").length;
  const header = entries[0];
  if (header === undefined || header.type !== "session" || typeof header.id !== "string") {
    return { entries: [], skippedLines: lines, unreadable: lines > 0 };
  }
  return { entries, skippedLines: lines - entries.length, unreadable: false };
}

function parseHistory(query: HistoryQuery, file: string): HistorySnapshot {
  const read = readSessionForHistory(file);
  if (read.unreadable) return { messages: [], tools: [], corrupted: true };
  if (read.skippedLines > 0) {
    console.warn(`[pibot] session ${file}: skipped ${String(read.skippedLines)} unreadable line(s)`);
  }
  // In-memory manager: pi still owns the tree and branch walk, but nothing is written back.
  const entries = SessionManager.inMemory(dirname(file), undefined, read.entries).getBranch();

  const messages: ChatMessage[] = [];
  const tools = new Map<string, ToolCallView>();
  const pendingPlanArgs = new Map<string, unknown>();
  let lastPlan: PlanItem[] | undefined;
  /** Owner messages since the last plan update; a plan left untouched this long is dropped. */
  let userTurnsSincePlan = 0;
  /** From a USER_ATTACHMENTS entry, for the user message right after it. */
  let nextUserAttachments: Attachment[] | undefined;
  /** Group prompts live on the shared session; they are not private-chat bubbles. */
  let skippingRoom = false;
  /** The live stream stamps a job or wakeup turn's replies with their lane; a reload does the same. */
  let replyOrigin: "job" | "wakeup" | undefined;

  for (const entry of entries) {
    if (entry.type === "custom") {
      if (entry.customType === USER_ATTACHMENTS_CUSTOM_TYPE) {
        nextUserAttachments = userAttachmentsOf(entry.data);
        continue;
      }
      // Restart notices and other visible system entries: persisted, but never
      // part of the model context.
      if (
        entry.customType === STEP_LIMIT_CUSTOM_TYPE ||
        entry.customType === FALLBACK_REPLY_CUSTOM_TYPE ||
        entry.customType === OPENER_CUSTOM_TYPE
      ) {
        const text = noticeText(entry.data);
        if (text === undefined) continue;
        // Successful ask replies already live in the folded thread; do not replay the dump.
        if (entry.customType === FALLBACK_REPLY_CUSTOM_TYPE && isAskSuccessReplyBody(text)) continue;
        // The opener keeps the time it was shown at, just before its tool message.
        const stored = (entry.data as { createdAt?: unknown }).createdAt;
        const parsed = typeof stored === "number" && Number.isFinite(stored) ? stored : Date.parse(entry.timestamp);
        messages.push({
          id: entry.id,
          botId: query.botId,
          role: entry.customType === FALLBACK_REPLY_CUSTOM_TYPE ? "system" : "assistant",
          text,
          ...(entry.customType === FALLBACK_REPLY_CUSTOM_TYPE && replyOrigin !== undefined ? { origin: replyOrigin } : {}),
          createdAt: Number.isFinite(parsed) ? parsed : 0,
        });
        continue;
      }
      if (entry.customType !== SESSION_NOTICE_CUSTOM_TYPE) continue;
      const text = noticeText(entry.data);
      if (text === undefined) continue;
      const parsed = Date.parse(entry.timestamp);
      messages.push({
        id: entry.id,
        botId: query.botId,
        role: "system",
        text,
        createdAt: Number.isFinite(parsed) ? parsed : 0,
      });
      continue;
    }
    if (entry.type === "compaction") {
      // Same divider the live context.compacted event draws, so it survives a reload.
      const parsed = Date.parse(entry.timestamp);
      messages.push({
        id: compactionDividerId(entry.firstKeptEntryId),
        botId: query.botId,
        role: "system",
        text: compactionDividerText(entry.tokensBefore),
        createdAt: Number.isFinite(parsed) ? parsed : 0,
      });
      continue;
    }
    if (entry.type === "custom_message") continue;
    if (entry.type !== "message") continue;
    const message = entry.message;
    const createdAt = timestampOf(message, entry.timestamp);
    const identity = messageIdentityOf(message);

    if (message.role === "user") {
      const attachments = nextUserAttachments;
      nextUserAttachments = undefined;
      // Injected job/wakeup text is for the bot; the live stream hides it too.
      const injected = textOfUserMessage(message.content);
      if (isRoomPromptText(injected)) {
        skippingRoom = true;
        continue;
      }
      skippingRoom = false;
      const lane = laneOf(injected);
      replyOrigin = lane === "job" || lane === "autonomous" ? laneOrigin(lane) : undefined;
      if (isHiddenPrivateUserText(injected)) continue;
      const originBot = isAskFollowUp(injected) || isBotInboundText(injected);
      if (!originBot) userTurnsSincePlan += 1;
      messages.push({
        id: entry.id,
        ...identity,
        botId: query.botId,
        role: "user",
        text: stripSteerPrefix(textOfUserMessage(message.content)),
        ...(attachments !== undefined ? { attachments } : {}),
        ...(originBot ? { origin: "bot" as const } : {}),
        createdAt,
      });
      continue;
    }

    if (message.role === "assistant") {
      const calls = toolCallsOf(message);
      const pushMessageUserBubbles = (): void => {
        for (const call of calls) {
          if (call.name !== MESSAGE_USER_TOOL_NAME) continue;
          const bubbleText = messageUserTextFromArgs(call.arguments);
          if (bubbleText !== undefined) {
            messages.push({
              id: messageUserBubbleId(call.id),
              botId: query.botId,
              role: "assistant",
              text: bubbleText,
              ...(replyOrigin === undefined ? {} : { origin: replyOrigin }),
              createdAt,
            });
          }
        }
      };
      const pushAskOutBubbles = (): void => {
        for (const call of calls) {
          if (call.name !== ASK_BOT_TOOL_NAME) continue;
          const args = askBotArgsFrom(call.arguments);
          if (args === undefined) continue;
          messages.push({
            id: askOutBubbleId(call.id),
            botId: query.botId,
            role: "assistant",
            text: args.message,
            origin: "bot",
            fromBotId: args.bot,
            createdAt,
          });
        }
      };
      if (skippingRoom) {
        pushMessageUserBubbles();
        pushAskOutBubbles();
        continue;
      }
      // "NO_REPLY" is how the bot stays quiet; the live stream drops it, so must a reload.
      const raw = assistantMessageText(message);
      const text = isSilentReply(raw) ? "" : raw;
      const thinking = assistantThinkingText(message);
      const visibleCalls = calls.filter(
        (call) => call.name !== MESSAGE_USER_TOOL_NAME && call.name !== MESSAGE_ROOM_TOOL_NAME,
      );
      // Keep tool-only assistant messages: they anchor the folded tool list.
      if (text !== "" || visibleCalls.length > 0) {
        messages.push({
          id: entry.id,
          ...identity,
          botId: query.botId,
          role: "assistant",
          text,
          ...(thinking === "" ? {} : { thinking }),
          ...(replyOrigin === undefined ? {} : { origin: replyOrigin }),
          createdAt,
        });
      }
      pushMessageUserBubbles();
      pushAskOutBubbles();
      for (const call of visibleCalls) {
        const intent = toolIntentFromArgs(call.name, call.arguments);
        tools.set(call.id, {
          id: call.id,
          botId: query.botId,
          messageId: entry.id,
          name: call.name,
          class: toolClassOf(call.name),
          summary: summarizeToolCall(call.name, call.arguments),
          status: "running",
          startedAt: createdAt,
          ...(intent === undefined ? {} : { intent }),
          ...pictureField(call.name, call.arguments),
        });
        if (call.name === "update_plan") {
          pendingPlanArgs.set(call.id, call.arguments);
        }
      }
      continue;
    }

    if (message.role === "toolResult") {
      const view = tools.get(message.toolCallId);
      if (!view) continue;
      const output = toolResultText({ content: message.content });
      view.status = statusOfToolResult(message.isError, output);
      view.endedAt = createdAt;
      // An open card's result only tells the model its turn is over; how the card ended is the
      // card store's to say (the server fills that in), so the row carries no text of its own.
      if (output !== "" && !(message.isError !== true && isOpenCardResult(message))) {
        view.output = truncateToolOutput(output);
      }
      if (view.name === "update_plan" && view.status === "ok") {
        const args = pendingPlanArgs.get(message.toolCallId);
        if (args !== undefined) {
          const applied = applyPlanItems(parsePlanArgs(args), {
            merge: planMergeOf(args),
            current: lastPlan ?? [],
          });
          if (applied.ok) {
            lastPlan = applied.items;
            userTurnsSincePlan = 0;
          }
        }
      }
      const attachments = view.status === "ok" ? attachmentsFromToolResult(message) : [];
      if (attachments.length > 0) {
        const index = messages.findIndex((item) => item.id === view.messageId);
        const owner = index >= 0 ? messages[index] : undefined;
        if (owner !== undefined) {
          messages[index] = { ...owner, attachments: attachments.reduce(mergeAttachments, owner.attachments ?? []) };
        }
      }
    }
  }

  // A finished or abandoned plan is over: a reload must not bring it back.
  const plan =
    lastPlan !== undefined && isPlanOpen(lastPlan) && userTurnsSincePlan < PLAN_STALE_USER_TURNS ? lastPlan : undefined;
  return {
    messages,
    tools: [...tools.values()].sort((left, right) => left.startedAt - right.startedAt),
    ...(plan !== undefined ? { plan } : {}),
  };
}

function snapshotFor(query: HistoryQuery, file: string): HistorySnapshot {
  const stat = statSync(file);
  const cached = historyCache.get(file);
  if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    historyCache.delete(file);
    historyCache.set(file, cached);
    return cached.snapshot;
  }
  const snapshot = parseHistory(query, file);
  historyCache.delete(file);
  historyCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, snapshot });
  while (historyCache.size > MAX_CACHED_BOTS) {
    const oldest = historyCache.keys().next().value;
    if (oldest === undefined) break;
    historyCache.delete(oldest);
  }
  return snapshot;
}

function copySnapshot(snapshot: HistorySnapshot): HistorySnapshot {
  return {
    messages: snapshot.messages.map((message) => ({
      ...message,
      ...(message.clientIds !== undefined ? { clientIds: [...message.clientIds] } : {}),
      ...(message.attachments !== undefined ? { attachments: [...message.attachments] } : {}),
    })),
    tools: snapshot.tools.map((tool) => ({ ...tool })),
    ...(snapshot.plan !== undefined ? { plan: snapshot.plan.map((item) => ({ ...item })) } : {}),
    ...(snapshot.corrupted === true ? { corrupted: true } : {}),
  };
}

export function readHistory(query: HistoryQuery): HistoryPage {
  const limit = clampLimit(query.limit);
  const file = sessionFilePath(query.dataDir, query.botId);
  if (!existsSync(file)) return { messages: [], tools: [], hasMore: false };

  const snapshot = copySnapshot(snapshotFor(query, file));
  if (query.turnLive !== true) {
    // A persisted tool call without a result means the process died mid-tool (or
    // the turn was aborted): nothing is running after a restart.
    for (const view of snapshot.tools) {
      if (view.status === "running") {
        view.status = "cancelled";
        view.endedAt = view.startedAt;
      }
    }
  }
  const filtered = messagesBefore(snapshot.messages, query.before);
  const hasMore = filtered.length > limit;
  const page = hasMore ? filtered.slice(filtered.length - limit) : filtered;
  const pageIds = new Set(page.map((message) => message.id));
  const pageTools = snapshot.tools
    .filter((tool) => pageIds.has(tool.messageId))
    .sort((left, right) => left.startedAt - right.startedAt);

  const pageResult: HistoryPage = { messages: page, tools: pageTools, hasMore };
  if (query.before === undefined && snapshot.plan !== undefined) {
    pageResult.plan = snapshot.plan;
  }
  if (snapshot.corrupted === true) {
    pageResult.corrupted = true;
  }
  return pageResult;
}

/** Last successfully applied update_plan, if any. Used to rehydrate a session. */
export function readLatestPlan(query: { botId: BotId; dataDir: string }): PlanItem[] | undefined {
  return readHistory({ botId: query.botId, dataDir: query.dataDir, limit: MAX_HISTORY_LIMIT }).plan;
}
