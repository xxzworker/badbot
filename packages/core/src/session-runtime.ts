import { hasResultReceiptInFile } from "./jobs/private-result-receipt.js";
import { randomUUID } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
  Attachment,
  BotActivity,
  BotId,
  ChatMessage,
  ContextUsageView,
  PlanItem,
  ServerEvent,
} from "@pibot/protocol";
import { isSilentReply } from "@pibot/protocol";
import { activityOf, createActivityTracker, type ThinkingSummarizer } from "./activity.js";
import { createModelFallback } from "./model-fallback.js";
import type { BotContextMessage, BotSession, LeaveNoteOptions } from "./bot-session.js";
import { pruneStalePageState, pruneStaleToolOutput } from "./context-pruning.js";
import { createInputBatches, JOB_BATCH_CLOSED, JOB_BATCH_STOPPED, type JobTurnInput } from "./input-batches.js";
import {
  assistantMessageText,
  createEventMapper,
  userMessageText,
  type AssistantUsage,
  type EventMapper,
} from "./events.js";
import { createPlanTracker } from "./plan-tracker.js";
import { classifyReply } from "./policy/silence.js";
import type { RunLogSink, RunOutcome, RunTrigger } from "./run-log.js";
import { RunLogger } from "./run-log.js";
import { applyMediaNote, applySteerPrefix, applyTimeStamp, isSteerPrefixed, messageSourceOf, stripTimeStamp } from "./steer.js";
import { attachmentPromptNotes, type AttachmentPromptOptions } from "./uploads.js";
import { isAskFollowUp, isBotInboundText } from "./follow-up.js";
import {
  ASK_NOTE_CUSTOM_TYPE,
  OPENER_CUSTOM_TYPE,
  SESSION_NOTICE_CUSTOM_TYPE,
} from "./history.js";
import { createInputEcho, type UnechoedAttachment } from "./input-echo.js";
import { createRunGuards, handedOffToBackground, SPEAKS_TO_OWNER, startsBackgroundWork } from "./run-guards.js";
import { isCardAnswerText } from "./tools/owner-card.js";
import { REACT_TOOL_NAME } from "./tools/react.js";
import { enterRoomTurn, takeStoppedRoomTurn } from "./rooms/turn-context.js";
import { isJobFollowUp, isWakeupFollowUp } from "./wakeup-format.js";
import { createWakeupLane } from "./wakeup-lane.js";
import {
  COMPACTING_SHOWN_AFTER_MS,
  createSessionCompaction,
  type PendingBusyCompact,
} from "./session-compaction.js";
export { COMPACTING_SHOWN_AFTER_MS } from "./session-compaction.js";
import {
  BUSY_ELSEWHERE_LABEL,
  isAbortError,
  isCardEvent,
  isVisibleEvent,
  laneOf,
  LENGTH_LIMIT_NOTE,
  NO_REPLY_NOTE,
  OPENER_EXEMPT_TOOLS,
  OPENER_TEXT,
  SERVER_OPENER_ENABLED,
  usageView,
  withRoomId,
  userAbortError,
} from "./session-events.js";
export {
  LENGTH_LIMIT_NOTE,
  MAX_IDENTICAL_TOOL_CALLS,
  NO_REPLY_NOTE,
  MAX_STEPS_PER_RUN,
  OPENER_TEXT,
  PROGRESS_NUDGE_JOB_STEPS,
  PROGRESS_NUDGE_JOB_TEXT,
  PROGRESS_NUDGE_MAX_MID,
  PROGRESS_NUDGE_MID_MS,
  PROGRESS_NUDGE_MID_STEPS,
  PROGRESS_NUDGE_MID_TEXT,
  PROGRESS_NUDGE_OPENING_MS,
  PROGRESS_NUDGE_STEER_STEPS,
  PROGRESS_NUDGE_STEER_TEXT,
  PROGRESS_NUDGE_STEPS,
  PROGRESS_NUDGE_TEXT,
  SERVER_OPENER_ENABLED,
  STEER_MERGE_MS,
  STEP_LIMIT_NOTE,
} from "./session-events.js";

/** Narrow face of pi's AgentSession that tests can fake. */
export interface PiSessionLike {
  readonly isStreaming: boolean;
  /** Transcript access used to persist notices that live outside the model context. */
  readonly sessionManager?: {
    appendCustomEntry(customType: string, data?: unknown): string;
    appendContextEdit?(targetId: string, replacement: null): string;
    getSessionFile?(): string | undefined;
    getBranch?(): ReadonlyArray<{ type: string; id: string; message?: unknown }>;
    buildSessionContext?(): { messages: readonly BotContextMessage[] };
  };
  readonly messages?: readonly BotContextMessage[];
  prompt(text: string, options?: { images?: ImageContent[] }): Promise<void>;
  steer(text: string, images?: ImageContent[]): Promise<unknown>;
  /** Steers pi holds until the running tools return. */
  getSteeringMessages?(): readonly string[];
  followUp(text: string, images?: ImageContent[]): Promise<unknown>;
  abort(): Promise<void>;
  compact(): Promise<unknown>;
  getContextUsage(): ContextUsageView | undefined;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  dispose(): void;
  readonly autoRetryEnabled?: boolean;
  setAutoRetryEnabled?(enabled: boolean): void;
  sendCustomMessage?(
    message: {
      customType: string;
      content: string | Array<{ type: "text"; text: string } | ImageContent>;
      display: boolean;
    },
    options?: { triggerTurn?: boolean },
  ): Promise<void>;
}

export interface AttachBotSessionOptions {
  botId: BotId;
  session: PiSessionLike;
  model?: string;
  now?: () => number;
  newId?: () => string;
  onUsage?: (usage: AssistantUsage) => void;
  initialPlan?: PlanItem[];
  setModel?: (modelId: string) => Promise<void>;
  setProviderApiKey?: (providerId: string, apiKey: string) => Promise<void>;
  removeProviderApiKey?: (providerId: string) => Promise<void>;
  /** Refresh mutable settings only after this prompt owns the session. */
  beforePrompt?: () => void;
  /** Temporarily ask pi's threshold check to trigger auto-compaction at the next step boundary. */
  setCompactRequested?: (requested: boolean) => void;
  /** Optional one-shot model used when the primary provider fails before text. */
  fallbackModel?: string | null;
  /** Writes the live thinking status line; absent = "思考中" throughout. Activity events only. */
  summarizeThinking?: ThinkingSummarizer;
  /** Structured sink for run timing logs; omitted = no logging. */
  log?: RunLogSink;
  /** Trigger for turns this session starts: "chat" (default) or "room". */
  runTrigger?: RunTrigger;
  /** Rooms only; attached to every run log line. */
  roomId?: string;
  /** Running jobs or unanswered asks will wake this bot later; absent = none. */
  hasOpenWork?: () => boolean;
  /** Execute-wrapper gate for direct-chat first-round tool calls. */
  /** Monotonic clock in milliseconds (run timing). Default: performance.now */
  monotonic?: () => number;
  /** Run id factory. Default: crypto.randomUUID */
  newRunId?: () => string;
  /** Local media/workspace context used to turn received files into model-only notes. */
  attachmentPrompt?: AttachmentPromptOptions;
}

/** Raw user message text before stripSteerPrefix, so steer interjections can be detected. */
function rawUserMessageText(message: { content: string | readonly { type: string; text?: string }[] }): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
}

/**
 * Adapt a pi AgentSession (or a fake) to BotSession: activity, plan, steer
 * prefix, compaction, wakeup silence.
 */
export function attachBotSession(options: AttachBotSessionOptions): BotSession {
  const { botId, session } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? ((): string => randomUUID());
  const mapper: EventMapper = createEventMapper({
    botId,
    now,
    newId,
    onUsage: (usage) => {
      runs.addUsage({ input: usage.inputTokens, cacheRead: usage.cacheReadTokens, output: usage.outputTokens });
      options.onUsage?.(usage);
    },
  });
  const activity = createActivityTracker(
    now,
    options.summarizeThinking === undefined
      ? undefined
      : { summarize: options.summarizeThinking, onUpdate: (next) => emitActivity(next) },
  );
  const listeners = new Set<(event: ServerEvent) => void>();
  const defaultTrigger: RunTrigger = options.runTrigger ?? "chat";
  const runs = new RunLogger({
    botId,
    defaultTrigger,
    // A room reply is buffered by the room runtime and may be dropped as
    // NO_REPLY, so its first response is only confirmed when the turn ends.
    // Group turns in a shared session defer per run (runs.begin with a roomId).
    deferFirstResponse: defaultTrigger === "room",
    ...(options.roomId !== undefined ? { roomId: options.roomId } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.monotonic !== undefined ? { monotonic: options.monotonic } : {}),
    now,
    ...(options.newRunId !== undefined ? { newRunId: options.newRunId } : {}),
  });

  const planTracker = createPlanTracker({
    botId,
    ...(options.initialPlan !== undefined ? { initialPlan: options.initialPlan } : {}),
    now,
    emit,
    session,
  });
  let lastContext: ContextUsageView | undefined;
  let lastActivity: BotActivity | null = null;
  let disposed = false;
  /** Set while a group-chat prompt owns this shared session. */
  let currentRoomId: string | undefined;
  /**
   * The agent run in progress and the place it serves: the private chat or one group. Input for
   * another place waits for it to end instead of joining it, or the reply lands in the wrong place.
   */
  /** `prompted`: pi was handed the prompt, so a non-streaming pi means this run is winding down. */
  let run: { roomId: string | undefined; ended: Promise<void>; prompted: boolean } | undefined;
  /** The current agent run already showed the owner text (or the server opener). */
  let spokeThisRun = false;
  /** An owner message in this run has had nothing visible after it yet (see NO_REPLY_NOTE). */
  let owedReply = false;
  /** Branch length when the current agent run started; the run's own entries come after it. */
  let runStartEntries = 0;
  /** Set before an owner stop reaches pi; late error-shaped events are still cancellations. */
  let abortRequested = false;
  /** pi's stopReason on the last assistant message of the current turn. */
  let lastStopReason: string | undefined;
  /** Final assistant text of the current turn (rooms use it to detect NO_REPLY). */
  let lastAssistantText: string | undefined;
  /** A visible card was emitted in the current turn. */
  let sawCard = false;

  function readAssistantFailure(event: AgentSessionEvent): void {
    modelFallback.handleEvent(event);
    if (event.type === "message_end" && event.message.role === "assistant") {
      lastStopReason = event.message.stopReason;
      lastAssistantText = assistantMessageText(event.message);
    }
  }

  function emit(events: ServerEvent[]): void {
    const stamped = currentRoomId === undefined ? events : withRoomId(events, currentRoomId);
    for (const event of stamped) {
      for (const listener of listeners) listener(event);
    }
  }

  const modelFallback = createModelFallback({
    botId,
    initialModel: options.model,
    fallbackModel: options.fallbackModel,
    session,
    ...(options.setModel !== undefined ? { setModel: options.setModel } : {}),
    ...(options.beforePrompt !== undefined ? { beforePrompt: options.beforePrompt } : {}),
    now,
    emit,
    abortRequested: () => abortRequested,
    disposed: () => disposed,
  });

  const compaction = createSessionCompaction({
    botId,
    session,
    now,
    emitActivity,
    ...(options.setCompactRequested !== undefined ? { setCompactRequested: options.setCompactRequested } : {}),
    hasRun: () => run !== undefined,
    isSettlingRun: () => run?.prompted === true && !session.isStreaming,
    waitOutSettlingRun,
    disposed: () => disposed,
    abortRequested: () => abortRequested,
  });

  function emitActivity(next: BotActivity | null | undefined): void {
    if (next === undefined) return;
    if (currentRoomId !== undefined) {
      // Remember the group turn's own line, so bots.list after a reload shows the room busy
      // instead of the 1:1 chat. Idle is a bare activity null and would leak into that sidebar.
      lastActivity = next === null ? null : { ...next, roomId: currentRoomId };
      if (next === null) return;
      emit([{ type: "bot.activity", botId, activity: { ...next, roomId: currentRoomId } }]);
      return;
    }
    lastActivity = next;
    emit([{ type: "bot.activity", botId, activity: next }]);
  }

  const wakeupLane = createWakeupLane({
    botId,
    now,
    newId,
    emit,
    persistEntry,
    roomId: () => currentRoomId,
  });

  function maybeEmitReceived(): void {
    if (wakeupLane.lane() !== "interactive" || currentRoomId !== undefined || lastActivity !== null) return;
    emitActivity(activityOf("received", now()));
  }

  /** A persisted system row the owner sees; history keeps it and the model context never does. */
  function noticeEvents(text: string): ServerEvent[] {
    const trimmed = text.trim();
    if (trimmed === "") return [];
    const message: ChatMessage = {
      id: persistEntry(SESSION_NOTICE_CUSTOM_TYPE, trimmed) ?? newId(),
      botId,
      role: "system",
      text: trimmed,
      createdAt: now(),
    };
    return [
      { type: "message.start", message },
      { type: "message.end", botId, messageId: message.id, message },
    ];
  }

  /**
   * Outside the wakeup/job buffer (owner chats, bot messages, channels) a reply that is only
   * "NO_REPLY" is not held back while it streams, so its final text is blanked: the web shows
   * nothing for it and channels send nothing.
   */
  function dropSilentMarker(events: ServerEvent[]): ServerEvent[] {
    return events.map((event) => {
      if (event.type !== "message.end" || event.message.role !== "assistant") return event;
      if (!isSilentReply(event.message.text)) return event;
      return { ...event, message: { ...event.message, text: "" } };
    });
  }

  const inputEcho = createInputEcho({
    session,
    roomId: () => currentRoomId,
    lane: () => wakeupLane.lane(),
  });

  async function textForModel(text: string, attachments: Attachment[] | undefined): Promise<string> {
    const withMedia = applyMediaNote(text, attachments);
    if (options.attachmentPrompt === undefined) return withMedia;
    const notes = await attachmentPromptNotes(attachments, options.attachmentPrompt);
    if (notes.length === 0) return withMedia;
    return `${withMedia}${withMedia === "" || withMedia.endsWith("\n") ? "" : "\n"}${notes.join("\n")}`;
  }

  /** The owner's answer on a card wakes the bot as a hidden message; the card already shows it. */
  function dropCardAnswer(events: ServerEvent[]): ServerEvent[] {
    return events.filter(
      (event) =>
        !(
          (event.type === "message.start" || event.type === "message.end") &&
          event.message.role === "user" &&
          isCardAnswerText(event.message.text)
        ),
    );
  }

  function persistEntry(customType: string, text: string): string | undefined {
    try {
      return session.sessionManager?.appendCustomEntry(customType, { text });
    } catch {
      return undefined;
    }
  }

  function isEditableRunMessage(message: unknown): boolean {
    if (typeof message !== "object" || message === null || !("role" in message)) return false;
    const role = message.role;
    return role === "user" || role === "assistant" || role === "toolResult";
  }

  /**
   * A moderation block is deterministic: while the blocked turn stays in context, every later request
   * trips it again. Take the whole run out of what the model sees; the chat still shows it.
   */
  function omitRefusedRun(): void {
    const manager = session.sessionManager;
    if (manager?.appendContextEdit === undefined || manager.getBranch === undefined) return;
    for (const entry of manager.getBranch().slice(runStartEntries)) {
      // pi persists a system message inside the first run; appendContextEdit only accepts user/assistant/toolResult.
      if (entry.type === "message" && isEditableRunMessage(entry.message)) {
        manager.appendContextEdit(entry.id, null);
      }
    }
  }

  const guards = createRunGuards({
    botId,
    defaultTrigger,
    now,
    newId,
    emit,
    session,
    persistEntry,
    flushCancelledTools: () => mapper.flushCancelledTools(),
    endRun: (outcome) => runs.end(outcome),
    roomId: () => currentRoomId,
    lane: () => wakeupLane.lane(),
    lanePrompt: () => wakeupLane.lanePrompt(),
    abortRequested: () => abortRequested,
    ...(options.hasOpenWork !== undefined ? { hasOpenWork: options.hasOpenWork } : {}),
  });

  /**
   * The first assistant message of a private-chat run that only calls tools gets a short line
   * before it. Persisted as a custom entry: history shows it, the model context does not.
   */
  function openerEvents(event: AgentSessionEvent): ServerEvent[] {
    if (!SERVER_OPENER_ENABLED) return [];
    if (event.type !== "message_end" || event.message.role !== "assistant") return [];
    if (wakeupLane.lane() !== "interactive" || currentRoomId !== undefined || defaultTrigger !== "chat") return [];
    if (spokeThisRun) return [];
    const message = event.message;
    const calls = message.content.filter((block) => block.type === "toolCall");
    if (calls.some((call) => OPENER_EXEMPT_TOOLS.has(call.name))) {
      // message_user and the owner cards already put text in front of the owner.
      if (calls.some((call) => SPEAKS_TO_OWNER.has(call.name))) spokeThisRun = true;
      return [];
    }
    if (classifyReply(assistantMessageText(message), "interactive") === "deliver") {
      spokeThisRun = true;
      return [];
    }
    if (calls.length === 0 || message.stopReason === "error" || message.stopReason === "aborted") return [];
    spokeThisRun = true;
    // Just before the tool message, so live and history both list it above the tool steps.
    const createdAt = (typeof message.timestamp === "number" ? message.timestamp : now()) - 1;
    let id: string | undefined;
    try {
      id = session.sessionManager?.appendCustomEntry(OPENER_CUSTOM_TYPE, { text: OPENER_TEXT, createdAt });
    } catch {
      id = undefined;
    }
    const opener: ChatMessage = { id: id ?? newId(), botId, role: "assistant", text: OPENER_TEXT, createdAt };
    return [
      { type: "message.start", message: opener },
      { type: "message.end", botId, messageId: opener.id, message: opener },
    ];
  }

  // Order of side effects in onPiEvent:
  // failure read -> compaction flags -> agent_start resets -> user message_start lane logic ->
  // owed-reply/loop guard -> plan -> arming -> activity -> echo -> mapper -> identity stamp ->
  // opener/rewrite pipeline -> replyTo/streamed -> attachments entry -> visible/card bookkeeping ->
  // context.update -> compaction reminder -> agent_settled -> emit -> busy-compact settle ->
  // step/nudge/unarmed checks.
  function onPiEvent(event: AgentSessionEvent): void {
    readAssistantFailure(event);
    if (event.type === "compaction_start") {
      compaction.onCompactionStart();
    }
    let completedBusyCompact: PendingBusyCompact | undefined;
    if (event.type === "compaction_end") {
      completedBusyCompact = compaction.onCompactionEnd();
    }

    if (event.type === "agent_start") {
      inputEcho.resetForRun();
      runStartEntries = session.sessionManager?.getBranch?.().length ?? 0;
      // A queued follow-up starts a new turn without going through
      // runPromptAttempt(), so clear the previous turn's failure here too.
      modelFallback.clearFailure();
      lastStopReason = undefined;
      lastAssistantText = undefined;
      sawCard = false;
      guards.resetForRun();
      wakeupLane.resetForRun();
      spokeThisRun = false;
      runs.turnStarted();
    }

    // pi runs queued follow-ups inside the same agent run, so the lane follows the
    // user message being answered, not the moment a follow-up was queued.
    if (event.type === "message_start" && event.message.role === "user") {
      const userText = userMessageText(event.message);
      if (currentRoomId === undefined && defaultTrigger === "chat" && isOwnerText(userText) && !isCardAnswerText(userText)) {
        planTracker.countOwnerTurn();
      }
      const next = wakeupLane.beginUserMessage(userText);
      guards.startSegment(next === "interactive" && isSteerPrefixed(rawUserMessageText(event.message)));
      // pi only reaches a queued job or wake once the owner's part of the run is over.
      if (next !== "interactive" && owedReply) {
        owedReply = false;
        emit(noticeEvents(NO_REPLY_NOTE));
      }
      wakeupLane.emitJobEndLines(userText);
    }

    if (event.type === "message_end" && event.message.role === "assistant") {
      wakeupLane.onAssistantMessageEnd(event.message);
    }

    if (event.type === "tool_execution_start") {
      guards.guardToolLoop(event);
      wakeupLane.recordTool(event.toolName);
      // A reaction is the whole answer; a background job reports back on its own.
      if (event.toolName === REACT_TOOL_NAME || startsBackgroundWork(event.args)) owedReply = false;
    }
    // A foreground command that moved itself to the background reports back on its own too.
    if (event.type === "tool_execution_end" && handedOffToBackground(event)) owedReply = false;

    planTracker.handleEvent(event);
    guards.trackArming(event);
    const nextActivity = activity.onPiEvent(event);
    compaction.handleActivity(event, nextActivity);

    if (event.type === "message_start" && event.message.role === "user") {
      inputEcho.onUserMessageStart(event.message);
    }
    const rawMapped = mapper.map(event);
    if (event.type === "message_end" && (event.message.role === "user" || event.message.role === "assistant")) {
      inputEcho.stampEndedMessage(event.message, event.message.role, rawMapped);
    }
    const mapped = [
      ...openerEvents(event),
      ...dropSilentMarker(wakeupLane.rewrite(dropCardAnswer(inputEcho.withEchoAttachments(rawMapped)))),
    ];
    if (event.type === "message_end" && (event.message.role === "assistant" || event.message.role === "user")) {
      if (inputEcho.recordEndedMessages(event.message, mapped) && defaultTrigger === "chat") {
        owedReply = true;
      }
    }
    if (event.type === "message_end" && event.message.role === "user") {
      inputEcho.persistUserAttachments();
    }
    // Timed after the wakeup buffer: a hidden NO_REPLY never becomes "visible".
    if (mapped.some(isCardEvent)) sawCard = true;
    if (mapped.some(isVisibleEvent)) runs.visible();
    // A streamed NO_REPLY delta counts as visible above; only a settled message or a card answers.
    if (wakeupLane.hasUsedMessageUser() || mapped.some((item) => isCardEvent(item) || (item.type === "message.end" && isVisibleEvent(item)))) {
      owedReply = false;
    }
    const extra: ServerEvent[] = [];

    if (event.type === "message_end" && event.message.role === "assistant") {
      const usage = usageView(session.getContextUsage());
      if (usage !== undefined) {
        lastContext = usage;
        extra.push({ type: "context.update", botId, usage });
      }
    }

    if (event.type === "compaction_end") {
      extra.push(...compaction.buildCompactedEvent(event, completedBusyCompact !== undefined, planTracker.compactionReminder()));
    }

    if (event.type === "agent_settled") {
      const failure = modelFallback.failure();
      if (failure?.category === "content_filter") omitRefusedRun();
      inputEcho.clearUnconsumedJobResults();
      // The room runtime drops a NO_REPLY/empty reply instead of broadcasting it,
      // so for rooms "no visible output" is decided by the final text, not by
      // whether a delta was produced.
      const roomSilent =
        (defaultTrigger === "room" || runs.inRoom()) &&
        !sawCard &&
        classifyReply(lastAssistantText ?? "", "interactive") !== "deliver";
      const outcome: RunOutcome =
        lastStopReason === "aborted" || abortRequested
          ? "aborted"
          : failure !== undefined || lastStopReason === "error"
            ? "error"
            : roomSilent
              ? "silent"
            : "success";
      extra.push(...wakeupLane.takeSilentTurnOnSettle());
      runs.end(outcome);
      if (outcome !== "aborted") planTracker.remindUnfinishedPlan();
      // A reply cut at the output limit stops mid-sentence; say so in private chat. Rooms, jobs
      // and wakes have their own silent-turn handling.
      if (
        lastStopReason === "length" &&
        !guards.noticed() &&
        wakeupLane.lane() === "interactive" &&
        currentRoomId === undefined &&
        defaultTrigger === "chat"
      ) {
        extra.push(...noticeEvents(LENGTH_LIMIT_NOTE));
      } else if (owedReply && outcome === "success" && !guards.noticed() && wakeupLane.lane() === "interactive") {
        extra.push(...noticeEvents(NO_REPLY_NOTE));
      }
      owedReply = false;
      wakeupLane.resetAfterSettle();
    }

    emit([...mapped, ...extra]);

    if (event.type === "compaction_end" && completedBusyCompact !== undefined) {
      compaction.settleBusyCompact(completedBusyCompact, event);
    }

    if (event.type === "agent_settled" && run === undefined) {
      compaction.settlePendingAfterRun();
    }

    // After the assistant message reaches listeners, so the note lands after it.
    if (event.type === "message_end" && event.message.role === "assistant") {
      guards.onAssistantMessageEnd(event);
    }
  }

  const unsubscribeSession = session.subscribe(onPiEvent);

  /** Every model turn gets the same local date line, including autonomous follow-ups. */
  function stampOwnerText(text: string, roomId?: string): string {
    return applyTimeStamp(text, now(), messageSourceOf(text, roomId));
  }

  /** The job/wakeup/ask prefixes identify the trigger; everything else is the session default. */
  function triggerFor(text: string): RunTrigger {
    const unmarked = stripTimeStamp(text);
    if (isAskFollowUp(unmarked)) return "ask";
    if (isJobFollowUp(unmarked)) return "job";
    if (isWakeupFollowUp(unmarked)) return "wakeup";
    return defaultTrigger;
  }

  /**
   * A group turn waits for a free session; private input may join a private run. `owner`: the
   * private input is the owner's own message, whose chat should not look idle meanwhile.
   */
  async function waitForPlace(roomId: string | undefined, owner = false): Promise<void> {
    // A "busy, back soon" note while this group turn sits behind a private run.
    // waiting_bot is the closest existing kind; web presence still maps it to 等待回复
    // (a dedicated kind, or honoring activity.label, would need a protocol change).
    if (roomId !== undefined && run !== undefined && run.roomId === undefined) {
      emit([
        {
          type: "bot.activity",
          botId,
          activity: { kind: "waiting_bot", label: BUSY_ELSEWHERE_LABEL, roomId, since: now() },
        },
      ]);
    }
    // The other way round: the owner wrote in private while a group turn holds the session. The
    // group turn's own lines carry its roomId, so the private chat showed idle the whole wait.
    // Sent past emit(), which would stamp the running group's roomId on it.
    if (owner && roomId === undefined && run !== undefined && run.roomId !== undefined) {
      const event: ServerEvent = {
        type: "bot.activity",
        botId,
        activity: { kind: "waiting_bot", label: BUSY_ELSEWHERE_LABEL, since: now() },
      };
      for (const listener of listeners) listener(event);
    }
    while (run !== undefined && (roomId !== undefined || run.roomId !== undefined)) await run.ended;
  }

  /** The owner's own words, not a job, wake, ask or another bot's message. */
  function isOwnerText(text: string): boolean {
    return laneOf(text) === "interactive" && !isBotInboundText(text);
  }

  /** After waitForPlace(undefined) any run left is private (pi's own flag covers untracked ones). */
  /**
   * pi has settled but startRun has not cleared its run yet. A steer or follow-up handed to pi now
   * is parked in its queue with no run to read it, so the owner's message would sit unanswered
   * until they write again. Wait for that run to end instead.
   */
  async function waitOutSettlingRun(): Promise<void> {
    while (run?.prompted === true && !session.isStreaming) await run.ended;
  }

  function privateRunGoing(): boolean {
    return run !== undefined || session.isStreaming;
  }

  /** Start an agent run for one place; nothing else starts until it ends. */
  async function startRun(
    text: string,
    images: ImageContent[] | undefined,
    attachments: Attachment[] | undefined,
    roomId: string | undefined,
    clientIds: string[] = [],
    jobResultIds: string[] = [],
  ): Promise<void> {
    let end = (): void => undefined;
    const mine = { roomId, ended: new Promise<void>((resolve) => { end = resolve; }), prompted: false };
    abortRequested = false;
    run = mine;
    currentRoomId = roomId;
    const leaveRoom = roomId === undefined ? undefined : enterRoomTurn(botId, roomId);
    wakeupLane.markLane(text);
    maybeEmitReceived();
    const runId = roomId === undefined ? runs.begin(triggerFor(text)) : runs.begin("room", false, roomId);
    let pendingInput: UnechoedAttachment | undefined;
    try {
      const sent = await textForModel(stampOwnerText(text, roomId), attachments);
      if (closedFollowUp(text)) return;
      if (abortRequested) throw userAbortError();
      mine.prompted = true;
      await modelFallback.promptWithFallback(sent, images, () => {
        inputEcho.forgetInput(pendingInput);
        pendingInput = inputEcho.expectAttachments(sent, attachments, clientIds, images, jobResultIds);
      });
    } catch (error) {
      inputEcho.forgetInput(pendingInput);
      runs.fail(runId, isAbortError(error) ? "aborted" : "error");
      throw error;
    } finally {
      if (!mine.prompted) {
        runs.fail(runId, "aborted");
        emitActivity(null);
      }
      // The group turn is over: its busy line must not outlive it in bots.list.
      if (lastActivity?.roomId !== undefined) lastActivity = null;
      currentRoomId = undefined;
      leaveRoom?.();
      if (run === mine) run = undefined;
      end();
      compaction.settlePendingAfterRun();
    }
  }

  /** Queued behind the running private turn: pi answers it later in the same run, and the
   * lane switches when its user message starts. The current turn keeps its lane and gate. */
  async function queueFollowUp(text: string, images?: ImageContent[], attachments?: Attachment[], clientIds: string[] = [], jobResultIds: string[] = []): Promise<void> {
    const sent = await textForModel(stampOwnerText(text), attachments);
    if (closedFollowUp(text)) return;
    const pendingInput = inputEcho.expectAttachments(sent, attachments, clientIds, images, jobResultIds);
    const runId = runs.begin(triggerFor(text), true);
    try {
      if (images !== undefined && images.length > 0) {
        await session.followUp(sent, images);
      } else {
        await session.followUp(sent);
      }
    } catch (error) {
      inputEcho.forgetInput(pendingInput);
      runs.fail(runId, "error");
      throw error;
    }
  }

  /**
   * Owner messages sent while the bot works, held for one merge window so a burst ("wait", "use
   * JWT", "and add tests") reaches the model as one interjection instead of one reply each.
   * Job results that arrive while a private run is going are answered together once it ends.
   */
  const batches = createInputBatches({
    injectSteer,
    deliverJobTurn,
    abortRequested: () => abortRequested,
  });

  async function injectSteer(text: string, images?: ImageContent[], attachments?: Attachment[], clientIds: string[] = []): Promise<void> {
    await compaction.waitWhileCompacting();
    if (disposed) return;
    await waitForPlace(undefined, true);
    if (disposed) return;
    await waitOutSettlingRun();
    if (disposed) return;
    // The run it meant to steer is over (finished, or a group turn): the message gets its own turn.
    if (!privateRunGoing()) {
      await startRun(text, images, attachments, undefined, clientIds);
      return;
    }
    // No lane switch here: pi hands the steer over only after the current message ends, and the
    // lane follows when the steered message starts. Switching now let a hidden job or wake reply
    // that was still streaming leak out unbuffered.
    const prefixed = await textForModel(applySteerPrefix(stampOwnerText(text)), attachments);
    const pendingInput = inputEcho.expectAttachments(prefixed, attachments, clientIds, images);
    try {
      if (images !== undefined && images.length > 0) await session.steer(prefixed, images);
      else await session.steer(prefixed);
    } catch (error) {
      inputEcho.forgetInput(pendingInput);
      throw error;
    }
  }

  /** A dropped job result must reject so its durable outbox keeps it owed after a rebuild. */
  function closedFollowUp(text: string): boolean {
    if (!disposed) return false;
    if (triggerFor(text) === "job") throw new Error(JOB_BATCH_CLOSED);
    return true;
  }

  /**
   * Job results answered together get a turn of their own. A private run that started while they
   * waited (the owner wrote) is waited out instead of queueing them inside it, where pi would answer
   * each as a separate reply.
   */
  async function deliverJobTurn(take: () => JobTurnInput, stopped: () => boolean): Promise<void> {
    const check = (): void => {
      if (disposed) throw new Error(JOB_BATCH_CLOSED);
      if (stopped()) throw new Error(JOB_BATCH_STOPPED);
    };
    for (;;) {
      await compaction.waitWhileCompacting();
      check();
      await waitForPlace(undefined, false);
      check();
      await waitOutSettlingRun();
      check();
      if (!privateRunGoing()) {
        const { text, jobResultIds } = take();
        await startRun(text, undefined, undefined, undefined, [], jobResultIds);
        return;
      }
      const going = run;
      if (going === undefined) {
        // An untracked pi turn (test sessions only) has no end to wait for.
        const { text, jobResultIds } = take();
        await queueFollowUp(text, undefined, undefined, [], jobResultIds);
        return;
      }
      await going.ended;
      if (stopped() || abortRequested) throw new Error(JOB_BATCH_STOPPED);
    }
  }

  async function deliverFollowUp(
    text: string,
    images: ImageContent[] | undefined,
    attachments: Attachment[] | undefined,
    clientIds: string[] = [],
    jobResultIds: string[] = [],
  ): Promise<void> {
    await compaction.waitWhileCompacting();
    if (closedFollowUp(text)) return;
    await waitForPlace(undefined, isOwnerText(text));
    if (closedFollowUp(text)) return;
    // pi has settled but the run above has not cleared yet: handing a follow-up over now parks it
    // in pi's queue with nothing to read it, so an ask's answer would never reach the asker.
    await waitOutSettlingRun();
    if (closedFollowUp(text)) return;
    if (!privateRunGoing()) {
      await startRun(text, images, attachments, undefined, clientIds, jobResultIds);
      return;
    }
    // After waitForPlace a tracked run is private; an untracked pi turn has no end to wait for.
    const going = run;
    if (going !== undefined && (jobResultIds.length > 0 || triggerFor(text) === "job") && images === undefined && attachments === undefined) {
      await batches.batchJobResult(text, going.ended, jobResultIds);
      return;
    }
    await queueFollowUp(text, images, attachments, clientIds, jobResultIds);
  }

  return {
    botId,
    get isRunning(): boolean {
      return run !== undefined || session.isStreaming;
    },
    get compacting(): boolean {
      return compaction.isCompacting();
    },
    hasPendingJobResults: () => batches.hasPendingJobResults(),
    // Only owner messages are steered (injectSteer), so any steer pi still holds is one.
    ownerWaiting: () => (session.getSteeringMessages?.().length ?? 0) > 0,
    takePendingJobBatch: () => batches.takePendingJobBatch(),
    deliverJobBatch: (batch) => batches.deliverJobBatch(batch),
    getPlan: () => planTracker.getPlan(),
    getActivity: () => lastActivity,
    getContextUsage: () => lastContext,
    getContextMessages: (): readonly BotContextMessage[] => {
      const raw = session.sessionManager?.buildSessionContext?.().messages ?? session.messages ?? [];
      const pages = pruneStalePageState(raw);
      return pruneStaleToolOutput(pages ?? raw) ?? pages ?? raw;
    },
    async prompt(text: string, promptOptions?: { images?: ImageContent[]; attachments?: Attachment[]; roomId?: string; clientId?: string }): Promise<void> {
      await compaction.waitWhileCompacting();
      if (disposed) return;
      const roomId = promptOptions?.roomId;
      const clientIds = promptOptions?.clientId !== undefined ? [promptOptions.clientId] : [];
      await waitForPlace(roomId, isOwnerText(text));
      if (disposed) return;
      // The owner stopped this room while its turn waited behind another run: it never starts.
      if (roomId !== undefined && takeStoppedRoomTurn(botId, roomId)) return;
      if (roomId === undefined) await waitOutSettlingRun();
      if (disposed) return;
      // Private input that found a private run going (it waited out a group turn): queue behind it.
      if (roomId === undefined && privateRunGoing()) {
        await queueFollowUp(text, promptOptions?.images, promptOptions?.attachments, clientIds);
        return;
      }
      await startRun(text, promptOptions?.images, promptOptions?.attachments, roomId, clientIds);
    },
    steer: (text, images, attachments, clientId) => batches.enqueueSteer(text, images, attachments, clientId),
    async followUp(text: string, images?: ImageContent[], attachments?: Attachment[], clientId?: string, completedJobId?: string): Promise<void> {
      const consumed = (): boolean => {
        const file = session.sessionManager?.getSessionFile?.();
        return completedJobId !== undefined && file !== undefined && hasResultReceiptInFile(file, completedJobId);
      };
      if (completedJobId !== undefined && consumed()) return;
      await deliverFollowUp(text, images, attachments, clientId !== undefined ? [clientId] : [], completedJobId !== undefined ? [completedJobId] : []);
      // An aborted/queued input with no model output is still owed, even if pi resolved its prompt.
      if (completedJobId !== undefined && !consumed()) throw new Error("结果尚未处理，下次启动时再送。");
    },
    async setModel(modelId: string): Promise<void> {
      await modelFallback.switchModel(modelId);
    },
    async setProviderApiKey(providerId: string, apiKey: string): Promise<void> {
      modelFallback.resetCooldown(); // a fixed key should be tried on the next turn
      await options.setProviderApiKey?.(providerId, apiKey);
    },
    async removeProviderApiKey(providerId: string): Promise<void> {
      await options.removeProviderApiKey?.(providerId);
    },
    compact: () => compaction.compact(),
    async abort(): Promise<void> {
      abortRequested = true;
      modelFallback.cancelPendingRetry();
      batches.abort();
      compaction.abort();
      runs.abort();
      await session.abort();
      emit(mapper.flushCancelledTools());
      // pi may never emit agent_settled for a turn that was aborted before it
      // started; end() is a no-op when the normal path already closed the run.
      runs.end("aborted");
    },
    async notice(text: string): Promise<void> {
      emit(noticeEvents(text));
    },
    persistedMessageId: (messageId) => inputEcho.persistedMessageId(messageId),
    replyTarget: () => inputEcho.replyTarget(),
    async leaveNote(text: string, options?: LeaveNoteOptions): Promise<void> {
      const trimmed = text.trim();
      if (trimmed === "") return;
      if (session.sendCustomMessage === undefined) {
        throw new Error("session cannot leave a note");
      }
      const images = options?.images ?? [];
      const content = images.length === 0 ? trimmed : [{ type: "text" as const, text: trimmed }, ...images];
      await session.sendCustomMessage(
        { customType: options?.customType ?? ASK_NOTE_CUSTOM_TYPE, content, display: false },
        { triggerTurn: false },
      );
    },
    subscribe(listener: (event: ServerEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      modelFallback.cancelPendingRetry();
      inputEcho.dispose();
      batches.dispose();
      compaction.dispose();
      activity.dispose();
      unsubscribeSession();
      listeners.clear();
      session.dispose();
    },
  };
}
