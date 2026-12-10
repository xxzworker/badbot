import type { BotId, ChatMessage, ServerEvent } from "@pibot/protocol";
import { ASK_BOT_TOOL_NAME } from "./asks/runtime.js";
import { isAskOutBubbleId } from "./asks/display.js";
import { fallbackReply, jobEndLines } from "./follow-up.js";
import { FALLBACK_REPLY_CUSTOM_TYPE } from "./history.js";
import { classifyReply } from "./policy/silence.js";
import { laneOf, laneOrigin, stampOrigin, type Lane } from "./session-events.js";
import { isMessageUserBubbleId, MESSAGE_USER_TOOL_NAME } from "./tools/message-user.js";

const FALLBACK_DEDUPE_MS = 10 * 60_000;

export interface WakeupLaneDeps {
  botId: BotId;
  now: () => number;
  newId: () => string;
  emit: (events: ServerEvent[]) => void;
  persistEntry: (customType: string, text: string) => string | undefined;
  roomId: () => string | undefined;
}

export interface WakeupLane {
  lane(): Lane;
  lanePrompt(): string;
  hasUsedMessageUser(): boolean;
  markLane(text: string): void;
  resetForRun(): void;
  beginUserMessage(userText: string): Lane;
  emitJobEndLines(userText: string): void;
  onAssistantMessageEnd(message: { content: ReadonlyArray<{ type: string; name?: string }> }): void;
  recordTool(toolName: string): void;
  rewrite(events: ServerEvent[]): ServerEvent[];
  takeSilentTurnOnSettle(): ServerEvent[];
  resetAfterSettle(): void;
}

/**
 * Tracks the active execution lane (interactive / autonomous / job / ask), buffers autonomous
 * assistant output until NO_REPLY vs real speech is known, and deduplicates job/wakeup notices.
 */
export function createWakeupLane(deps: WakeupLaneDeps): WakeupLane {
  const { botId, now, newId, emit, persistEntry, roomId } = deps;

  /**
   * A job notice that the model failed to answer becomes one fallback line. When the same turn is
   * retried, the text is identical, so repeating it only stacked identical bubbles in the chat.
   */
  const recentFallbacks = new Map<string, number>();

  let lane: Lane = "interactive";
  /** The follow-up text that selected the current lane, for never-silent fallbacks. */
  let lanePrompt = "";
  let wakeupBuffer: ServerEvent[] = [];
  let bufferingAssistant = false;
  let autonomousSpoke = false;
  let pendingAutonomousSilent = false;
  let turnHasMessageUser = false;
  /** The current autonomous (wakeup/job) run, for the silent.turn summary. */
  let laneStartedAt = 0;
  let laneTools = 0;
  let laneLastTool: string | undefined;

  function startLaneSummary(): void {
    laneStartedAt = now();
    laneTools = 0;
    laneLastTool = undefined;
  }

  function silentTurn(): ServerEvent {
    return {
      type: "silent.turn",
      botId,
      reason: lane === "job" ? "job" : "wakeup",
      at: now(),
      summary: {
        tools: laneTools,
        durationMs: Math.max(0, now() - laneStartedAt),
        ...(laneLastTool === undefined ? {} : { lastTool: laneLastTool }),
      },
    };
  }

  /** False when the same line was shown moments ago (a retried follow-up says it again). */
  function freshFallback(text: string): boolean {
    const last = recentFallbacks.get(text);
    if (last !== undefined && now() - last < FALLBACK_DEDUPE_MS) return false;
    recentFallbacks.set(text, now());
    if (recentFallbacks.size > 20) {
      const oldest = [...recentFallbacks.entries()].sort((a, b) => a[1] - b[1])[0];
      if (oldest !== undefined) recentFallbacks.delete(oldest[0]);
    }
    return true;
  }

  function fallbackEvents(text: string, origin: "job" | "wakeup"): ServerEvent[] {
    // A system line, not a bubble: nobody said this, the job lane did. Reading it as the bot
    // speaking made a scheduler template look like a reply.
    const message: ChatMessage = {
      id: persistEntry(FALLBACK_REPLY_CUSTOM_TYPE, text) ?? newId(),
      botId,
      role: "system",
      text,
      origin,
      createdAt: now(),
    };
    return [
      { type: "message.start", message },
      { type: "message.end", botId, messageId: message.id, message },
    ];
  }

  function flushWakeupBuffer(end: ServerEvent & { type: "message.end" }): ServerEvent[] {
    bufferingAssistant = false;
    const text = end.message.text;
    const verdict = classifyReply(text, "autonomous");
    const buffered = wakeupBuffer;
    wakeupBuffer = [];
    if (verdict === "silent" || verdict === "empty") {
      if (turnHasMessageUser || autonomousSpoke) {
        pendingAutonomousSilent = true;
        return [];
      }
      const fallback = fallbackReply(lanePrompt);
      if (fallback !== undefined) {
        pendingAutonomousSilent = false;
        return freshFallback(fallback) ? fallbackEvents(fallback, laneOrigin(lane)) : [silentTurn()];
      }
      return [silentTurn()];
    }
    pendingAutonomousSilent = false;
    return buffered.map((event) => stampOrigin(event, laneOrigin(lane)));
  }

  function rewrite(events: ServerEvent[]): ServerEvent[] {
    if (lane === "interactive") return events;
    const out: ServerEvent[] = [];
    for (const event of events) {
      // [JOB]/[WAKEUP] stay hidden. ASK follow-ups are bot-to-bot: show them as origin "bot".
      if ((event.type === "message.start" || event.type === "message.end") && event.message.role === "user") {
        if (lane === "ask") {
          const message: ChatMessage = { ...event.message, origin: "bot" };
          if (event.type === "message.start") out.push({ type: "message.start", message });
          else out.push({ type: "message.end", botId: event.botId, messageId: event.messageId, message });
        }
        continue;
      }
      if (
        (event.type === "message.start" || event.type === "message.end") &&
        event.message.role === "assistant" &&
        (isMessageUserBubbleId(event.message.id) || isAskOutBubbleId(event.message.id))
      ) {
        autonomousSpoke = true;
        out.push(isAskOutBubbleId(event.message.id) ? event : stampOrigin(event, laneOrigin(lane)));
        continue;
      }
      if (event.type === "message.start" && event.message.role === "assistant") {
        bufferingAssistant = true;
        wakeupBuffer = [event];
        continue;
      }
      if (bufferingAssistant && event.type === "message.delta") {
        wakeupBuffer.push(event);
        continue;
      }
      if (bufferingAssistant && event.type === "message.end" && event.message.role === "assistant") {
        wakeupBuffer.push(event);
        out.push(...flushWakeupBuffer(event));
        continue;
      }
      out.push(event);
    }
    return out;
  }

  function markLane(text: string): void {
    lane = laneOf(text);
    lanePrompt = text;
    if (lane !== "interactive") startLaneSummary();
  }

  function beginUserMessage(userText: string): Lane {
    const next = laneOf(userText);
    lanePrompt = userText;
    if (next !== lane && next !== "interactive") {
      autonomousSpoke = false;
      turnHasMessageUser = false;
    }
    if (next !== "interactive") startLaneSummary();
    lane = next;
    return next;
  }

  function emitJobEndLines(userText: string): void {
    // A job's end is in the chat when the bot is handed it, whatever the reply says. A group
    // prompt can start with the same note; the room posts that line itself.
    if (lane === "job" && roomId() === undefined) {
      for (const line of jobEndLines(userText)) {
        if (freshFallback(line)) emit(fallbackEvents(line, "job"));
      }
    }
  }

  function onAssistantMessageEnd(message: { content: ReadonlyArray<{ type: string; name?: string }> }): void {
    turnHasMessageUser =
      message.content.some(
        (block) =>
          block.type === "toolCall" &&
          (block.name === MESSAGE_USER_TOOL_NAME || block.name === ASK_BOT_TOOL_NAME),
      ) || turnHasMessageUser;
  }

  function takeSilentTurnOnSettle(): ServerEvent[] {
    const out = pendingAutonomousSilent && !autonomousSpoke ? [silentTurn()] : [];
    pendingAutonomousSilent = false;
    return out;
  }

  return {
    lane: () => lane,
    lanePrompt: () => lanePrompt,
    hasUsedMessageUser: () => turnHasMessageUser,
    markLane,
    resetForRun: () => {
      autonomousSpoke = false;
      pendingAutonomousSilent = false;
      turnHasMessageUser = false;
    },
    beginUserMessage,
    emitJobEndLines,
    onAssistantMessageEnd,
    recordTool: (toolName: string) => {
      laneTools += 1;
      laneLastTool = toolName;
    },
    rewrite,
    takeSilentTurnOnSettle,
    resetAfterSettle: () => {
      lane = "interactive";
      bufferingAssistant = false;
      wakeupBuffer = [];
    },
  };
}
