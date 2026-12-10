import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BotId, ChatMessage, ServerEvent } from "@pibot/protocol";
import { ASK_BOT_TOOL_NAME } from "./asks/runtime.js";
import { assistantMessageText } from "./events.js";
import { STEP_LIMIT_CUSTOM_TYPE } from "./history.js";
import { promisesLaterStep, UNARMED_PROMISE_CUSTOM_TYPE, UNARMED_PROMISE_NOTE } from "./later-promise.js";
import { createQuietNudge } from "./quiet-nudge.js";
import { UPDATE_ROUTINE_TOOL_NAME } from "./routine.js";
import type { RunTrigger } from "./run-log.js";
import {
  loopGuardNotice,
  MAX_IDENTICAL_TOOL_CALLS,
  MAX_STEPS_PER_RUN,
  stableStringify,
  STEP_LIMIT_NOTE,
  type Lane,
} from "./session-events.js";
import type { PiSessionLike } from "./session-runtime.js";

export { SPEAKS_TO_OWNER } from "./quiet-nudge.js";

/** bash, ssh and run_subagent take background=true: the job's end wakes the bot later. */
export function startsBackgroundWork(args: unknown): boolean {
  return typeof args === "object" && args !== null && (args as Record<string, unknown>)["background"] === true;
}

/** A bash/ssh call that moved itself to the background ends with `{ details: { jobId } }`. */
export function handedOffToBackground(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): boolean {
  if (event.isError || (event.toolName !== "bash" && event.toolName !== "ssh")) return false;
  const result: unknown = event.result;
  if (typeof result !== "object" || result === null || !("details" in result)) return false;
  const details: unknown = result.details;
  if (typeof details !== "object" || details === null || !("jobId" in details)) return false;
  return typeof details.jobId === "string" && details.jobId !== "";
}

export interface RunGuardsDeps {
  botId: BotId;
  defaultTrigger: RunTrigger;
  now: () => number;
  newId: () => string;
  emit: (events: ServerEvent[]) => void;
  session: Pick<PiSessionLike, "abort" | "sendCustomMessage">;
  persistEntry: (customType: string, text: string) => string | undefined;
  flushCancelledTools: () => ServerEvent[];
  endRun: (outcome: "aborted" | "error") => void;
  roomId: () => string | undefined;
  lane: () => Lane;
  lanePrompt: () => string;
  abortRequested: () => boolean;
  hasOpenWork?: () => boolean;
}

export interface RunGuards {
  resetForRun(): void;
  startSegment(awaitingSteerReply: boolean): void;
  guardToolLoop(event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>): void;
  trackArming(event: AgentSessionEvent): void;
  onAssistantMessageEnd(event: Extract<AgentSessionEvent, { type: "message_end" }>): void;
  noticed(): boolean;
}

/**
 * Owns per-run safety guards: step limit, identical tool-call loop guard, quiet-run nudges,
 * and unarmed later-step promise detection.
 */
export function createRunGuards(deps: RunGuardsDeps): RunGuards {
  const { botId, defaultTrigger, now, newId, emit, session, persistEntry } = deps;

  const quietNudge = createQuietNudge({
    defaultTrigger,
    now,
    session,
    roomId: deps.roomId,
    lane: deps.lane,
    lanePrompt: deps.lanePrompt,
  });

  /** This turn already ended with a note of its own (step limit, tool loop). */
  let noticedThisTurn = false;
  /** Signature of the last tool call in this agent run and how often it repeated. */
  let lastToolSignature: string | undefined;
  let identicalToolCalls = 0;
  let loopGuardTripped = false;
  /** Assistant responses in this agent run, and whether the step limit already closed it. */
  let stepsThisRun = 0;
  let stepLimitTripped = false;
  /** This run started something that wakes the bot later (background work, a timer, an ask). */
  let armedThisRun = false;
  /** The unarmed-promise check already ran in this run. */
  let promiseChecked = false;
  const pendingRoutineActions = new Map<string, unknown>();

  function resetForRun(): void {
    noticedThisTurn = false;
    lastToolSignature = undefined;
    identicalToolCalls = 0;
    loopGuardTripped = false;
    stepsThisRun = 0;
    stepLimitTripped = false;
    quietNudge.resetForRun();
    armedThisRun = false;
    promiseChecked = false;
    pendingRoutineActions.clear();
  }

  /**
   * Stop a run that used all its steps and finish it with a visible note instead
   * of another unanswered tool call. The note is persisted as a custom entry so
   * a reload still ends the transcript with it.
   */
  function tripStepLimit(): void {
    if (stepLimitTripped) return;
    stepLimitTripped = true;
    noticedThisTurn = true;
    const note: ChatMessage = {
      id: newId(),
      botId,
      role: "assistant",
      text: STEP_LIMIT_NOTE,
      createdAt: now(),
    };
    emit([
      { type: "message.start", message: note },
      { type: "message.end", botId, messageId: note.id, message: note },
    ]);
    deps.endRun("aborted");
    // Same re-entrancy and late-tool cleanup as the identical-call guard.
    queueMicrotask(() => {
      void session
        .abort()
        .catch(() => undefined)
        .then(() => {
          emit(deps.flushCancelledTools());
          // pi persists a message after notifying listeners, so the note is
          // written only once the stopped step is safely in the transcript.
          persistEntry(STEP_LIMIT_CUSTOM_TYPE, STEP_LIMIT_NOTE);
        });
    });
  }

  function countStep(event: Extract<AgentSessionEvent, { type: "message_end" }>): void {
    if (event.message.role !== "assistant") return;
    stepsThisRun += 1;
    if (stepLimitTripped || stepsThisRun < MAX_STEPS_PER_RUN) return;
    // A final text answer needs no more steps; only another tool round does.
    if (event.message.content.some((block) => block.type === "toolCall")) tripStepLimit();
  }

  /** Background work, a timer or a question to another bot started in this run wakes the bot later. */
  function trackArming(event: AgentSessionEvent): void {
    if (event.type === "tool_execution_start") {
      if (startsBackgroundWork(event.args) || event.toolName === ASK_BOT_TOOL_NAME) armedThisRun = true;
      if (event.toolName === UPDATE_ROUTINE_TOOL_NAME) pendingRoutineActions.set(event.toolCallId, event.args);
      return;
    }
    if (event.type !== "tool_execution_end") return;
    if (handedOffToBackground(event)) armedThisRun = true;
    if (event.toolName !== UPDATE_ROUTINE_TOOL_NAME) return;
    const args = pendingRoutineActions.get(event.toolCallId);
    pendingRoutineActions.delete(event.toolCallId);
    const action = typeof args === "object" && args !== null ? (args as Record<string, unknown>)["action"] : undefined;
    if (!event.isError && (action === "create" || action === "update" || action === "resume")) armedThisRun = true;
  }

  /**
   * A private run whose final reply promises a later step ("等它压完我就发") while nothing will wake
   * the bot gets one hidden note and one more step, so the model arms a wake or corrects itself
   * instead of ending on a promise nobody keeps.
   */
  function checkUnarmedPromise(event: Extract<AgentSessionEvent, { type: "message_end" }>): void {
    const message = event.message;
    if (message.role !== "assistant" || promiseChecked) return;
    if (deps.lane() !== "interactive" || deps.roomId() !== undefined || defaultTrigger === "room") return;
    if (message.stopReason !== "stop" || message.content.some((block) => block.type === "toolCall")) return;
    if (deps.abortRequested() || stepLimitTripped || loopGuardTripped) return;
    promiseChecked = true;
    if (armedThisRun || deps.hasOpenWork?.() === true) return;
    if (!promisesLaterStep(assistantMessageText(message))) return;
    void session
      .sendCustomMessage?.(
        { customType: UNARMED_PROMISE_CUSTOM_TYPE, content: UNARMED_PROMISE_NOTE, display: false },
        { triggerTurn: true },
      )
      .catch(() => undefined);
  }

  /**
   * Stop a turn whose model keeps calling the same tool with the same args.
   * The streak is per agent run: a different tool or different args resets it.
   */
  function guardToolLoop(event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>): void {
    const args: unknown = event.args;
    const signature = `${event.toolName}\u0000${stableStringify(args)}`;
    if (signature === lastToolSignature) {
      identicalToolCalls += 1;
    } else {
      lastToolSignature = signature;
      identicalToolCalls = 1;
    }
    if (identicalToolCalls < MAX_IDENTICAL_TOOL_CALLS || loopGuardTripped) return;
    loopGuardTripped = true;
    noticedThisTurn = true;
    const notice: ChatMessage = {
      id: newId(),
      botId,
      role: "system",
      text: loopGuardNotice(event.toolName),
      createdAt: now(),
    };
    emit([
      { type: "message.start", message: notice },
      { type: "message.end", botId, messageId: notice.id, message: notice },
    ]);
    deps.endRun("error");
    // Aborting from inside pi's listener would re-enter a session that is still
    // dispatching this event; defer it to the next microtask.
    // pi leaves sibling tool calls of a parallel batch without an end event, so
    // close their cards the same way a manual stop does.
    queueMicrotask(() => {
      void session
        .abort()
        .then(() => emit(deps.flushCancelledTools()))
        .catch(() => undefined);
    });
  }

  return {
    resetForRun,
    startSegment: (awaitingSteerReply: boolean) => quietNudge.startSegment(awaitingSteerReply),
    guardToolLoop,
    trackArming,
    onAssistantMessageEnd: (event) => {
      countStep(event);
      quietNudge.nudge(event, stepLimitTripped || loopGuardTripped);
      checkUnarmedPromise(event);
    },
    noticed: () => noticedThisTurn,
  };
}
