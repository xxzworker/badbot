import { describe, expect, it } from "vitest";
import { decideQuietNudge, type QuietNudgeState } from "./quiet-nudge.js";
import {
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
} from "./session-events.js";

function baseNudgeState(overrides: Partial<QuietNudgeState> = {}): QuietNudgeState {
  return {
    hasSpokenInSegment: false,
    toolStepsSinceSpoke: 0,
    lastSpokeAt: 1000,
    awaitingSteerReply: false,
    openingNudged: false,
    midNudgesThisRun: 0,
    ...overrides,
  };
}

describe("decideQuietNudge", () => {
  it("triggers interactive opening nudge by step count or elapsed silence and fires only once", () => {
    let state = baseNudgeState();
    for (let i = 1; i < PROGRESS_NUDGE_STEPS; i += 1) {
      const step = decideQuietNudge(state, {
        isAwaitedJob: false,
        spoke: false,
        hasToolCalls: true,
        suppressed: false,
        now: 1000 + i * 1000,
      });
      expect(step.nudgeText).toBeUndefined();
      state = step.next;
    }

    const triggered = decideQuietNudge(state, {
      isAwaitedJob: false,
      spoke: false,
      hasToolCalls: true,
      suppressed: false,
      now: 5000,
    });
    expect(triggered.nudgeText).toBe(PROGRESS_NUDGE_TEXT);
    expect(triggered.next.openingNudged).toBe(true);

    // Repeating tool steps before speaking does not fire a second opening nudge.
    const second = decideQuietNudge(triggered.next, {
      isAwaitedJob: false,
      spoke: false,
      hasToolCalls: true,
      suppressed: false,
      now: 6000,
    });
    expect(second.nudgeText).toBeUndefined();

    // Time-based opening trigger on first tool step.
    const byTime = decideQuietNudge(baseNudgeState({ lastSpokeAt: 0 }), {
      isAwaitedJob: false,
      spoke: false,
      hasToolCalls: true,
      suppressed: false,
      now: PROGRESS_NUDGE_OPENING_MS,
    });
    expect(byTime.nudgeText).toBe(PROGRESS_NUDGE_TEXT);
  });

  it("handles steer tier and awaited-job tier", () => {
    let steerState = baseNudgeState({ awaitingSteerReply: true });
    for (let i = 1; i < PROGRESS_NUDGE_STEER_STEPS; i += 1) {
      steerState = decideQuietNudge(steerState, {
        isAwaitedJob: false,
        spoke: false,
        hasToolCalls: true,
        suppressed: false,
        now: 1500,
      }).next;
    }
    const steerNudge = decideQuietNudge(steerState, {
      isAwaitedJob: false,
      spoke: false,
      hasToolCalls: true,
      suppressed: false,
      now: 2000,
    });
    expect(steerNudge.nudgeText).toBe(PROGRESS_NUDGE_STEER_TEXT);
    expect(steerNudge.next.awaitingSteerReply).toBe(false);

    let jobState = baseNudgeState();
    for (let i = 1; i < PROGRESS_NUDGE_JOB_STEPS; i += 1) {
      jobState = decideQuietNudge(jobState, {
        isAwaitedJob: true,
        spoke: false,
        hasToolCalls: true,
        suppressed: false,
        now: 2000,
      }).next;
    }
    const jobNudge = decideQuietNudge(jobState, {
      isAwaitedJob: true,
      spoke: false,
      hasToolCalls: true,
      suppressed: false,
      now: 3000,
    });
    expect(jobNudge.nudgeText).toBe(PROGRESS_NUDGE_JOB_TEXT);
  });

  it("enforces mid-run cadence and cap after speaking", () => {
    let state = decideQuietNudge(baseNudgeState({ awaitingSteerReply: true }), {
      isAwaitedJob: false,
      spoke: true,
      hasToolCalls: true,
      suppressed: false,
      now: 1000,
    }).next;
    expect(state.hasSpokenInSegment).toBe(true);
    expect(state.awaitingSteerReply).toBe(false);

    for (let nudge = 0; nudge < PROGRESS_NUDGE_MAX_MID; nudge += 1) {
      const baseTime = state.lastSpokeAt;
      for (let i = 1; i < PROGRESS_NUDGE_MID_STEPS; i += 1) {
        state = decideQuietNudge(state, {
          isAwaitedJob: false,
          spoke: false,
          hasToolCalls: true,
          suppressed: false,
          now: baseTime + PROGRESS_NUDGE_MID_MS,
        }).next;
      }
      const res = decideQuietNudge(state, {
        isAwaitedJob: false,
        spoke: false,
        hasToolCalls: true,
        suppressed: false,
        now: baseTime + PROGRESS_NUDGE_MID_MS,
      });
      expect(res.nudgeText).toBe(PROGRESS_NUDGE_MID_TEXT);
      state = res.next;
    }

    // Exceeding PROGRESS_NUDGE_MAX_MID produces no further mid nudges.
    const baseTime = state.lastSpokeAt;
    for (let i = 0; i < PROGRESS_NUDGE_MID_STEPS; i += 1) {
      const res = decideQuietNudge(state, {
        isAwaitedJob: false,
        spoke: false,
        hasToolCalls: true,
        suppressed: false,
        now: baseTime + PROGRESS_NUDGE_MID_MS,
      });
      expect(res.nudgeText).toBeUndefined();
      state = res.next;
    }
  });
});
