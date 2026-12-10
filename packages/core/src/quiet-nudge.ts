import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { assistantMessageText } from "./events.js";
import { followUpKind } from "./follow-up.js";
import { classifyReply } from "./policy/silence.js";
import type { RunTrigger } from "./run-log.js";
import {
  PROGRESS_NUDGE_CUSTOM_TYPE,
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
  type Lane,
} from "./session-events.js";
import type { PiSessionLike } from "./session-runtime.js";
import { stripTimeStamp } from "./steer.js";
import { ASK_USER_TOOL_NAME } from "./tools/ask-user.js";
import { MESSAGE_USER_TOOL_NAME } from "./tools/message-user.js";
import { REQUEST_SECRET_TOOL_NAME } from "./tools/request-secret.js";

/** Tool calls that put something in front of the owner themselves: the turn has spoken. */
export const SPEAKS_TO_OWNER = new Set([MESSAGE_USER_TOOL_NAME, ASK_USER_TOOL_NAME, REQUEST_SECRET_TOOL_NAME]);

export interface QuietNudgeState {
  hasSpokenInSegment: boolean;
  toolStepsSinceSpoke: number;
  lastSpokeAt: number;
  awaitingSteerReply: boolean;
  openingNudged: boolean;
  midNudgesThisRun: number;
}

export interface QuietNudgeInput {
  isAwaitedJob: boolean;
  spoke: boolean;
  hasToolCalls: boolean;
  suppressed: boolean;
  now: number;
}

export interface QuietNudgeDecision {
  next: QuietNudgeState;
  nudgeText?: string;
}

function maybeMidNudge(
  state: QuietNudgeState,
  toolStepsSinceSpoke: number,
  silentMs: number,
  now: number,
): QuietNudgeDecision {
  if (
    state.midNudgesThisRun < PROGRESS_NUDGE_MAX_MID &&
    toolStepsSinceSpoke >= PROGRESS_NUDGE_MID_STEPS &&
    silentMs >= PROGRESS_NUDGE_MID_MS
  ) {
    return {
      next: {
        ...state,
        toolStepsSinceSpoke: 0,
        lastSpokeAt: now,
        midNudgesThisRun: state.midNudgesThisRun + 1,
      },
      nudgeText: PROGRESS_NUDGE_MID_TEXT,
    };
  }
  return { next: { ...state, toolStepsSinceSpoke } };
}

/** Pure state transition for the quiet-run nudge tiers (steer, job, opening, mid-run). */
export function decideQuietNudge(state: QuietNudgeState, input: QuietNudgeInput): QuietNudgeDecision {
  if (input.spoke || !input.hasToolCalls) {
    return {
      next: {
        ...state,
        hasSpokenInSegment: input.spoke ? true : state.hasSpokenInSegment,
        awaitingSteerReply: input.spoke ? false : state.awaitingSteerReply,
        toolStepsSinceSpoke: 0,
        lastSpokeAt: input.now,
        openingNudged: false,
      },
    };
  }

  const toolStepsSinceSpoke = state.toolStepsSinceSpoke + 1;
  if (input.suppressed) {
    return { next: { ...state, toolStepsSinceSpoke } };
  }
  const silentMs = input.now - state.lastSpokeAt;

  if (input.isAwaitedJob) {
    if (!state.hasSpokenInSegment && !state.openingNudged && toolStepsSinceSpoke >= PROGRESS_NUDGE_JOB_STEPS) {
      return {
        next: { ...state, toolStepsSinceSpoke, openingNudged: true },
        nudgeText: PROGRESS_NUDGE_JOB_TEXT,
      };
    }
    if (state.hasSpokenInSegment) {
      return maybeMidNudge(state, toolStepsSinceSpoke, silentMs, input.now);
    }
    return { next: { ...state, toolStepsSinceSpoke } };
  }

  if (state.awaitingSteerReply) {
    if (!state.hasSpokenInSegment && !state.openingNudged && toolStepsSinceSpoke >= PROGRESS_NUDGE_STEER_STEPS) {
      return {
        next: { ...state, toolStepsSinceSpoke, openingNudged: true, awaitingSteerReply: false },
        nudgeText: PROGRESS_NUDGE_STEER_TEXT,
      };
    }
    return { next: { ...state, toolStepsSinceSpoke } };
  }

  if (!state.hasSpokenInSegment) {
    if (
      !state.openingNudged &&
      (toolStepsSinceSpoke >= PROGRESS_NUDGE_STEPS ||
        (toolStepsSinceSpoke >= 1 && silentMs >= PROGRESS_NUDGE_OPENING_MS))
    ) {
      return {
        next: { ...state, toolStepsSinceSpoke, openingNudged: true },
        nudgeText: PROGRESS_NUDGE_TEXT,
      };
    }
    return { next: { ...state, toolStepsSinceSpoke } };
  }

  return maybeMidNudge(state, toolStepsSinceSpoke, silentMs, input.now);
}

export interface QuietNudgeDeps {
  defaultTrigger: RunTrigger;
  now: () => number;
  session: Pick<PiSessionLike, "sendCustomMessage">;
  roomId: () => string | undefined;
  lane: () => Lane;
  lanePrompt: () => string;
}

export interface QuietNudge {
  resetForRun(): void;
  startSegment(awaitingSteerReply: boolean): void;
  nudge(event: Extract<AgentSessionEvent, { type: "message_end" }>, suppressed: boolean): void;
}

/**
 * Three-tier silence guard (+ steer tier): reminds the model to speak when a private run or
 * user-awaited job wakeup goes quiet across tool-only steps. pi holds a context-only message
 * until the tool results are in, so it reaches the model before its next step.
 */
export function createQuietNudge(deps: QuietNudgeDeps): QuietNudge {
  const { defaultTrigger, now, session } = deps;
  let state: QuietNudgeState = {
    hasSpokenInSegment: false,
    toolStepsSinceSpoke: 0,
    lastSpokeAt: 0,
    awaitingSteerReply: false,
    openingNudged: false,
    midNudgesThisRun: 0,
  };

  function sendProgressNudge(content: string): void {
    void session
      .sendCustomMessage?.({ customType: PROGRESS_NUDGE_CUSTOM_TYPE, content, display: false }, { triggerTurn: false })
      .catch(() => undefined);
  }

  return {
    resetForRun: () => {
      state = {
        hasSpokenInSegment: false,
        toolStepsSinceSpoke: 0,
        lastSpokeAt: now(),
        awaitingSteerReply: false,
        openingNudged: false,
        midNudgesThisRun: 0,
      };
    },
    startSegment: (awaitingSteerReply: boolean) => {
      state = {
        ...state,
        hasSpokenInSegment: false,
        toolStepsSinceSpoke: 0,
        lastSpokeAt: now(),
        openingNudged: false,
        awaitingSteerReply,
      };
    },
    nudge: (event, suppressed) => {
      const message = event.message;
      if (message.role !== "assistant") return;
      if (deps.roomId() !== undefined || defaultTrigger !== "chat") return;
      const lane = deps.lane();
      const isInteractive = lane === "interactive";
      const jobKind = lane === "job" ? followUpKind(stripTimeStamp(deps.lanePrompt())) : undefined;
      const isAwaitedJob = jobKind === "job-finish" || jobKind === "job-quiet";
      if (!isInteractive && !isAwaitedJob) return;

      const calls = message.content.filter((block) => block.type === "toolCall");
      const calledOwnerTool = calls.some((call) => SPEAKS_TO_OWNER.has(call.name));
      // rewriteForWakeup buffers plain assistant text in the job lane, so only message_user / owner cards count.
      const spoke = isAwaitedJob
        ? calledOwnerTool
        : classifyReply(assistantMessageText(message), "interactive") === "deliver" || calledOwnerTool;

      const decision = decideQuietNudge(state, {
        isAwaitedJob,
        spoke,
        hasToolCalls: calls.length > 0,
        suppressed,
        now: now(),
      });
      state = decision.next;
      if (decision.nudgeText !== undefined) {
        sendProgressNudge(decision.nudgeText);
      }
    },
  };
}
