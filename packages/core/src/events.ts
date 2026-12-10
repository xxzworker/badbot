import { randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import {
  isAttachmentKind,
  toolClassOf,
  type Attachment,
  type BotId,
  type ChatMessage,
  type MessageId,
  type ServerEvent,
  type ToolCallView,
  type TurnState,
} from "@pibot/protocol";
import { stripSteerPrefix } from "./steer.js";
import { stripUntrustedFence } from "./untrusted.js";
import {
  messageUserBubbleId,
  messageUserTextFromArgs,
  MESSAGE_USER_TOOL_NAME,
} from "./tools/message-user.js";
import { MESSAGE_ROOM_TOOL_NAME } from "./tools/message-room.js";
import { isOpenCardResult } from "./tools/owner-card.js";
import { summarizePibotTool } from "./tools/summaries.js";
import { composeSubagentOutput, takeSubagentSteps } from "./tools/subagent-steps.js";
import { ASK_BOT_TOOL_NAME } from "./asks/runtime.js";
import { askBotArgsFrom, askOutBubbleId } from "./asks/display.js";

/**
 * pi session events -> pibot protocol events.
 *
 * Pure in the sense that matters here: no I/O, no timers, no globals beyond the
 * injectable clock/id factory. The mapper does keep per-turn state (current
 * assistant message id, live tool calls) because pi's event stream is stateful.
 */

export const MAX_TOOL_OUTPUT_CHARS = 4000;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function readString(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const TOOL_INTENT_MAX_CHARS = 20;

const INTENT_TOOL_NAMES = new Set(["bash", "ssh", "run_subagent"]);

/** The UI appends its own `…`, so a model-written `…`, `...`, `。` or `.` would double up. */
const TRAILING_SENTENCE_MARKS = /[…。.]+$/;

function capIntent(text: string): string {
  const trimmed = text.trim().replace(TRAILING_SENTENCE_MARKS, "").trim();
  const chars = Array.from(trimmed);
  return chars.length <= TOOL_INTENT_MAX_CHARS ? trimmed : chars.slice(0, TOOL_INTENT_MAX_CHARS).join("");
}

/** Model-written `title` for the status line. Only bash, ssh, run_subagent, and MCP tools. */
export function toolIntentFromArgs(name: string, args: unknown): string | undefined {
  if (!INTENT_TOOL_NAMES.has(name) && !name.startsWith("mcp__")) return undefined;
  const title = readString(asRecord(args), "title")?.trim();
  if (title === undefined || title === "") return undefined;
  const intent = capIntent(title);
  return intent === "" ? undefined : intent;
}

function withIntent(view: ToolCallView, args: unknown): ToolCallView {
  const intent = toolIntentFromArgs(view.name, args);
  return intent === undefined ? view : { ...view, intent };
}

/** The pictures a generate_image call asked for, by the tool's own defaults (one, square); nothing for other tools. */
export function pictureField(name: string, args: unknown): Pick<ToolCallView, "pictures"> {
  if (name !== "generate_image") return {};
  const record = asRecord(args);
  const count = record?.["count"];
  return {
    pictures: {
      count: typeof count === "number" && Number.isInteger(count) ? Math.min(4, Math.max(1, count)) : 1,
      aspect: readString(record, "aspect") ?? "1:1",
    },
  };
}

/** First non-empty line, trimmed. Tool arguments are often multi-line. */
export function firstLine(text: string): string {
  const [line = ""] = text.split(/\r?\n/, 1);
  return line.trim();
}

/** Output is stored in the protocol view; keep frames small. */
const TRUNCATED_SUFFIX = "\n…(truncated)";

export function truncateToolOutput(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  // Keep the head: it carries the command echo and the first error lines.
  return `${text.slice(0, Math.max(0, max - TRUNCATED_SUFFIX.length))}${TRUNCATED_SUFFIX}`;
}

const SUMMARY_KEYS: Record<string, readonly string[]> = {
  bash: ["command"],
  read: ["path", "file_path"],
  write: ["path", "file_path"],
  edit: ["path", "file_path"],
  ls: ["path"],
  grep: ["pattern"],
  find: ["pattern", "path"],
};

const FALLBACK_SUMMARY_KEYS = ["command", "path", "file_path", "pattern", "query", "url", "name"] as const;

/**
 * One-line human summary for a tool call, e.g. `bash: pnpm test`.
 * Never returns the raw argument JSON: the UI shows this verbatim.
 */
export function summarizeToolCall(name: string, args: unknown): string {
  const pibot = summarizePibotTool(name, args);
  if (pibot !== undefined) return pibot;
  const record = asRecord(args);
  const keys = SUMMARY_KEYS[name] ?? FALLBACK_SUMMARY_KEYS;
  for (const key of keys) {
    const value = readString(record, key);
    if (value !== undefined && value.trim() !== "") {
      return `${name}: ${clip(firstLine(value), 160)}`;
    }
  }
  return name;
}

export function parseAttachment(value: unknown): Attachment | undefined {
  const record = asRecord(value);
  const kind = record?.["kind"];
  const url = record?.["url"];
  if (!isAttachmentKind(kind) || typeof url !== "string" || url.trim() === "") {
    return undefined;
  }
  const attachment: Attachment = { kind, url };
  const name = record?.["name"];
  const mimeType = record?.["mimeType"];
  const size = record?.["size"];
  if (typeof name === "string" && name !== "") attachment.name = name;
  if (typeof mimeType === "string" && mimeType !== "") attachment.mimeType = mimeType;
  if (typeof size === "number" && Number.isFinite(size) && size >= 0) attachment.size = size;
  const generated = asRecord(record?.["generated"]);
  const toolCallId = generated?.["toolCallId"];
  const prompt = generated?.["prompt"];
  const model = generated?.["model"];
  if (typeof toolCallId === "string" && typeof prompt === "string") {
    attachment.generated = { toolCallId, prompt, ...(typeof model === "string" && model !== "" ? { model } : {}) };
  }
  return attachment;
}

/** Files a tool result carries: `details.attachments`, or the single `details.attachment` of older results. */
export function attachmentsFromToolResult(result: unknown): Attachment[] {
  const record = asRecord(result);
  if (record === undefined) return [];
  const nested = asRecord(record["details"]);
  const list = nested?.["attachments"] ?? record["attachments"];
  const raw: unknown[] = Array.isArray(list) ? list : [nested?.["attachment"] ?? record["attachment"]];
  return raw.flatMap((item) => {
    const attachment = parseAttachment(item);
    return attachment === undefined ? [] : [attachment];
  });
}

export function mergeAttachments(
  existing: Attachment[] | undefined,
  extra: Attachment,
): Attachment[] {
  const list = existing !== undefined ? [...existing] : [];
  if (list.some((item) => item.kind === extra.kind && item.url === extra.url)) return list;
  list.push(extra);
  return list;
}

/** Text blocks of a tool result (pi stores results as content blocks). */
export function toolResultText(result: unknown): string {
  if (typeof result === "string") return stripUntrustedFence(result);
  const content = asRecord(result)?.["content"];
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const block = asRecord(item);
    if (readString(block, "type") === "text") {
      const text = readString(block, "text");
      if (text !== undefined) parts.push(stripUntrustedFence(text));
    }
  }
  return parts.join("\n");
}

export function assistantMessageText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push(block.text);
  }
  return parts.join("\n\n");
}

/** Reasoning text of an assistant message; "" when the model did not think. */
export function assistantThinkingText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "thinking" && block.thinking.trim() !== "") parts.push(block.thinking);
  }
  return parts.join("\n\n");
}

/**
 * For each image of a prompt, pi appends a line for the model after a blank line:
 * "[Image: original WxH, displayed at WxH. …]", "[Image converted from A to B.]" or
 * "[Image omitted: …]". Those lines are for the model, never for a chat bubble. Only that
 * trailing block (and pi's blank-line separator) is removed and the owner's text is left
 * exactly as sent: the server matches pi's echo to the sent message by its text, and a
 * mismatch shows the message twice.
 */
const IMAGE_HINT_LINE = /^\[Image(?:: original \d+x\d+, displayed at \d+x\d+\.| converted from \S+ to \S+\.| omitted: )[^\]]*\]$/;

export function stripImagePlaceholders(text: string): string {
  if (!text.includes("[Image")) return text;
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0 && IMAGE_HINT_LINE.test(lines[end - 1] ?? "")) end -= 1;
  if (end === lines.length) return text;
  // pi joins with "\n\n" before the hints: drop that separator, nothing else.
  return lines.slice(0, end).join("\n").replace(/\n{1,2}$/, "");
}

/** pi's image hints come after our media note, and that note is only stripped at the end: hints go first. */
export function userMessageText(message: { content: string | readonly { type: string; text?: string }[] }): string {
  if (typeof message.content === "string") {
    return stripSteerPrefix(stripImagePlaceholders(message.content));
  }
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return stripSteerPrefix(stripImagePlaceholders(parts.join("\n")));
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

/** pi reports an aborted tool as an error result with this text. */
function isAbortedToolResult(isError: boolean, text: string): boolean {
  return isError && /aborted|operation aborted|cancelled|canceled/i.test(text);
}

interface AnnouncedTool {
  messageId: MessageId;
  name: string;
  args: unknown;
  startedAt: number;
  createdAt: number;
}

export interface AssistantUsage {
  botId: BotId;
  model: string;
  /** 1 for an assistant turn; 0 for background spend (cache warming, compaction summaries). */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

function usageTotals(botId: BotId, model: string, usage: Usage, turns: number): AssistantUsage {
  return {
    botId,
    model,
    turns,
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    costUsd: usage.cost.total,
  };
}

/** Pull token/cost totals off a finished assistant message. */
export function usageFromAssistantMessage(botId: BotId, message: AssistantMessage): AssistantUsage {
  return usageTotals(botId, `${message.provider}/${message.model}`, message.usage, 1);
}

export interface EventMapperOptions {
  botId: BotId;
  /** Injectable clock (epoch ms). Default: Date.now */
  now?: () => number;
  /** Injectable message id factory. Default: crypto.randomUUID */
  newId?: () => MessageId;
  /** Tool output cap in characters. Default: 4000 */
  maxToolOutputChars?: number;
  /** Called once per finished assistant message that carries pi-ai usage. */
  onUsage?: (usage: AssistantUsage) => void;
}

export interface EventMapper {
  /** Map one pi session event to zero or more protocol events. */
  map(event: AgentSessionEvent): ServerEvent[];
  /**
   * Emit `cancelled` for tools that were announced by the assistant message but
   * never reported an end. pi breaks out of its tool loop on abort, so the tail
   * of a tool batch can otherwise stay "running" forever in the UI.
   */
  flushCancelledTools(): ServerEvent[];
}

export function createEventMapper(options: EventMapperOptions): EventMapper {
  const { botId } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? ((): MessageId => randomUUID());
  const maxToolOutput = options.maxToolOutputChars ?? MAX_TOOL_OUTPUT_CHARS;
  const onUsage = options.onUsage;
  /** Compaction results carry usage but no model; they run on the session's current model. */
  let lastUsageModel: string | undefined;

  let turnState: TurnState = "idle";
  let assistantMessageId: MessageId | undefined;
  let userMessageId: MessageId | undefined;
  const liveTools = new Map<string, ToolCallView>();
  const announcedTools = new Map<string, AnnouncedTool>();
  const endedTools = new Set<string>();
  const assistantById = new Map<MessageId, ChatMessage>();

  function rememberAssistant(id: MessageId, message: ChatMessage): void {
    assistantById.set(id, message);
    while (assistantById.size > 64) {
      const oldest = assistantById.keys().next().value;
      if (oldest === undefined) break;
      assistantById.delete(oldest);
    }
  }

  function setTurnState(next: TurnState): ServerEvent[] {
    if (turnState === next) return [];
    turnState = next;
    return [{ type: "turn.state", botId, state: next }];
  }

  function chatMessage(
    id: MessageId,
    role: ChatMessage["role"],
    text: string,
    createdAt: number,
  ): ChatMessage {
    return { id, botId, role, text, createdAt };
  }

  /** Prefer pi's own message timestamp so live ids and history agree on order. */
  function createdAtOf(message: { timestamp?: number }): number {
    return typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : now();
  }

  function startTool(
    toolCallId: string,
    name: string,
    args: unknown,
    messageId: MessageId,
    startedAt: number,
  ): ServerEvent[] {
    const view = withIntent(
      {
        id: toolCallId,
        botId,
        messageId,
        name,
        class: toolClassOf(name),
        summary: summarizeToolCall(name, args),
        status: "running",
        startedAt,
        ...pictureField(name, args),
      },
      args,
    );
    liveTools.set(toolCallId, view);
    return [{ type: "tool.update", tool: view }];
  }

  function finishTool(toolCallId: string, status: ToolCallView["status"], output: string | undefined): ServerEvent[] {
    const view = liveTools.get(toolCallId);
    if (!view) return [];
    // A helper's own steps stay out of the model's context; they only widen this step's output.
    const full = composeSubagentOutput(output, takeSubagentSteps(toolCallId));
    const next: ToolCallView = {
      ...view,
      status,
      endedAt: now(),
      ...(full !== undefined && full !== "" ? { output: truncateToolOutput(full, maxToolOutput) } : {}),
    };
    liveTools.delete(toolCallId);
    endedTools.add(toolCallId);
    return [{ type: "tool.update", tool: next }];
  }

  function onMessageStart(message: AgentSessionEvent & { type: "message_start" }): ServerEvent[] {
    if (message.message.role === "user") {
      const id = newId();
      userMessageId = id;
      const text = userMessageText(message.message);
      return [{ type: "message.start", message: chatMessage(id, "user", text, createdAtOf(message.message)) }];
    }
    if (message.message.role === "assistant") {
      const id = newId();
      assistantMessageId = id;
      return [
        {
          type: "message.start",
          message: chatMessage(id, "assistant", assistantMessageText(message.message), createdAtOf(message.message)),
        },
      ];
    }
    return [];
  }

  function onMessageUpdate(event: AgentSessionEvent & { type: "message_update" }): ServerEvent[] {
    const inner = event.assistantMessageEvent;
    if (inner.type !== "text_delta" && inner.type !== "thinking_delta") return [];
    if (inner.delta === "" || assistantMessageId === undefined) return [];
    if (inner.type === "thinking_delta") {
      return [{ type: "message.delta", botId, messageId: assistantMessageId, textDelta: inner.delta, thinking: true }];
    }
    return [{ type: "message.delta", botId, messageId: assistantMessageId, textDelta: inner.delta }];
  }

  function onMessageEnd(message: AgentSessionEvent & { type: "message_end" }): ServerEvent[] {
    const agentMessage = message.message;
    if (agentMessage.role === "user") {
      const id = userMessageId ?? newId();
      userMessageId = undefined;
      return [
        {
          type: "message.end",
          botId,
          messageId: id,
          message: chatMessage(id, "user", userMessageText(agentMessage), createdAtOf(agentMessage)),
        },
      ];
    }
    if (agentMessage.role === "assistant") {
      const id = assistantMessageId ?? newId();
      assistantMessageId = undefined;
      const thinking = assistantThinkingText(agentMessage);
      const message: ChatMessage = {
        ...chatMessage(id, "assistant", assistantMessageText(agentMessage), createdAtOf(agentMessage)),
        ...(thinking === "" ? {} : { thinking }),
      };
      rememberAssistant(id, message);
      const events: ServerEvent[] = [
        {
          type: "message.end",
          botId,
          messageId: id,
          message,
        },
      ];
      // pi runs the tools after the assistant message is finalized; remember them
      // so an aborted batch can still be reported as cancelled.
      for (const call of toolCallsOf(agentMessage)) {
        announcedTools.set(call.id, {
          messageId: id,
          name: call.name,
          args: call.arguments,
          startedAt: now(),
          createdAt: message.createdAt,
        });
      }
      if (onUsage !== undefined) {
        const usage = usageFromAssistantMessage(botId, agentMessage);
        lastUsageModel = usage.model;
        onUsage(usage);
      }
      return events;
    }
    return [];
  }

  function onToolStart(event: AgentSessionEvent & { type: "tool_execution_start" }): ServerEvent[] {
    if (endedTools.has(event.toolCallId)) return [];
    const announced = announcedTools.get(event.toolCallId);
    const messageId = announced?.messageId ?? assistantMessageId ?? newId();
    announcedTools.delete(event.toolCallId);
    if (event.toolName === MESSAGE_USER_TOOL_NAME) {
      const text = messageUserTextFromArgs(event.args);
      if (text === undefined) return [];
      endedTools.add(event.toolCallId);
      const id = messageUserBubbleId(event.toolCallId);
      const message = chatMessage(id, "assistant", text, announced?.createdAt ?? now());
      return [
        { type: "message.start", message },
        { type: "message.end", botId, messageId: id, message },
      ];
    }
    if (event.toolName === MESSAGE_ROOM_TOOL_NAME) {
      // The tool persist+broadcasts into the room; this session must not grow a private bubble.
      endedTools.add(event.toolCallId);
      return [];
    }
    if (event.toolName === ASK_BOT_TOOL_NAME) {
      const started = startTool(event.toolCallId, event.toolName, event.args, messageId, now());
      const args = askBotArgsFrom(event.args);
      if (args === undefined) return started;
      const id = askOutBubbleId(event.toolCallId);
      const message: ChatMessage = {
        ...chatMessage(id, "assistant", args.message, announced?.createdAt ?? now()),
        origin: "bot",
        fromBotId: args.bot,
      };
      return [
        { type: "message.start", message },
        { type: "message.end", botId, messageId: id, message },
        ...started,
      ];
    }
    return startTool(event.toolCallId, event.toolName, event.args, messageId, now());
  }

  function onToolUpdate(event: AgentSessionEvent & { type: "tool_execution_update" }): ServerEvent[] {
    const view = liveTools.get(event.toolCallId);
    if (!view) return [];
    const output = toolResultText(event.partialResult);
    const next: ToolCallView = {
      ...view,
      ...(output !== "" ? { output: truncateToolOutput(output, maxToolOutput) } : {}),
    };
    liveTools.set(event.toolCallId, next);
    return [{ type: "tool.update", tool: next }];
  }

  function onToolEnd(event: AgentSessionEvent & { type: "tool_execution_end" }): ServerEvent[] {
    if (event.toolName === MESSAGE_USER_TOOL_NAME || event.toolName === MESSAGE_ROOM_TOOL_NAME) return [];
    if (!event.isError && isOpenCardResult(event.result)) {
      // The card outlives this turn: its row stays "running" until the owner answers (the UI
      // closes it from ask.resolved / secret.resolved), so a stop or a later turn never marks it.
      liveTools.delete(event.toolCallId);
      endedTools.add(event.toolCallId);
      return [];
    }
    const output = toolResultText(event.result);
    const status: ToolCallView["status"] = isAbortedToolResult(event.isError, output)
      ? "cancelled"
      : event.isError
        ? "error"
        : "ok";
    const ownerId = liveTools.get(event.toolCallId)?.messageId;
    const events = finishTool(event.toolCallId, status, output);
    if (status !== "ok" || ownerId === undefined) return events;
    const attachments = attachmentsFromToolResult(event.result);
    if (attachments.length === 0) return events;
    const owner = assistantById.get(ownerId);
    if (owner === undefined) return events;
    const next: ChatMessage = { ...owner, attachments: attachments.reduce(mergeAttachments, owner.attachments ?? []) };
    rememberAssistant(ownerId, next);
    events.push({ type: "message.end", botId, messageId: ownerId, message: next });
    return events;
  }

  function onAgentEnd(event: AgentSessionEvent & { type: "agent_end" }): ServerEvent[] {
    const messages = event.messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === "assistant") {
        return message.stopReason === "aborted" ? flushCancelledTools() : [];
      }
    }
    return [];
  }

  function flushCancelledTools(): ServerEvent[] {
    const events: ServerEvent[] = [];
    for (const toolCallId of [...liveTools.keys()]) {
      events.push(...finishTool(toolCallId, "cancelled", undefined));
    }
    for (const [toolCallId, announced] of [...announcedTools]) {
      announcedTools.delete(toolCallId);
      if (endedTools.has(toolCallId)) continue;
      if (announced.name === MESSAGE_USER_TOOL_NAME || announced.name === MESSAGE_ROOM_TOOL_NAME) {
        endedTools.add(toolCallId);
        continue;
      }
      const view = withIntent(
        {
          id: toolCallId,
          botId,
          messageId: announced.messageId,
          name: announced.name,
          class: toolClassOf(announced.name),
          summary: summarizeToolCall(announced.name, announced.args),
          status: "cancelled",
          startedAt: announced.startedAt,
          endedAt: now(),
        },
        announced.args,
      );
      endedTools.add(toolCallId);
      events.push({ type: "tool.update", tool: view });
    }
    return events;
  }

  function map(event: AgentSessionEvent): ServerEvent[] {
    switch (event.type) {
      case "agent_start":
        return setTurnState("running");
      case "agent_settled":
        return setTurnState("idle");
      case "agent_end":
        return onAgentEnd(event);
      case "message_start":
        return onMessageStart(event);
      case "message_update":
        return onMessageUpdate(event);
      case "message_end":
        return onMessageEnd(event);
      case "tool_execution_start":
        return onToolStart(event);
      case "tool_execution_update":
        return onToolUpdate(event);
      case "tool_execution_end":
        return onToolEnd(event);
      case "entry_appended":
        // pi's cache warmer persists its refresh requests as usage entries; they cost money too.
        if (onUsage !== undefined && event.entry.type === "usage") {
          onUsage(usageTotals(botId, `${event.entry.provider}/${event.entry.model}`, event.entry.usage, 0));
        }
        return [];
      case "compaction_end":
        if (onUsage !== undefined && event.result?.usage !== undefined && lastUsageModel !== undefined) {
          onUsage(usageTotals(botId, lastUsageModel, event.result.usage, 0));
        }
        return [];
      default:
        // turn_start/turn_end/retry/queue events have no UI surface.
        return [];
    }
  }

  return { map, flushCancelledTools };
}
