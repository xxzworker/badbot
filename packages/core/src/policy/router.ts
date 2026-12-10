import type {
  BusyInputMode,
  BusyState,
  InboundDecision,
  InboundKind,
} from "./types.js";

function decideForBusyUser(
  state: BusyState,
  mode: BusyInputMode,
): InboundDecision {
  if (mode === "queue") {
    return { action: "follow_up", reason: "queue" };
  }
  if (mode === "interrupt") {
    if (state.activeJobs > 0) {
      return {
        action: "follow_up",
        demotedFrom: "interrupt",
        reason: "interrupt-demoted-active-jobs",
      };
    }
    if (state.compacting) {
      return {
        action: "follow_up",
        demotedFrom: "interrupt",
        reason: "interrupt-demoted-compacting",
      };
    }
    return { action: "abort_then_prompt", reason: "interrupt" };
  }
  if (state.compacting) {
    return { action: "follow_up", reason: "compacting" };
  }
  return { action: "steer", reason: "steer" };
}

function decideWhileCompactingIdle(kind: InboundKind): InboundDecision {
  if (kind === "wakeup") {
    return { action: "defer", reason: "wakeup-while-compacting" };
  }
  if (kind === "job_done") {
    return { action: "follow_up", reason: "job-done-while-compacting" };
  }
  return { action: "follow_up", reason: "compacting" };
}

export function decideInbound(
  input: { kind: InboundKind; hasImages?: boolean },
  state: BusyState,
  mode: BusyInputMode,
): InboundDecision {
  if (!state.running) {
    if (state.compacting) return decideWhileCompactingIdle(input.kind);
    return { action: "prompt", reason: "idle" };
  }
  if (input.kind === "wakeup") {
    return { action: "defer", reason: "wakeup-while-busy" };
  }
  if (input.kind === "job_done") {
    return { action: "follow_up", reason: "job-done-while-busy" };
  }

  const decision = decideForBusyUser(state, mode);
  if (input.hasImages === true && decision.action === "steer") {
    return { action: "follow_up", reason: "steer-images-to-follow-up" };
  }
  return decision;
}
