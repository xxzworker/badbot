/**
 * Policy-layer contracts. Pure data + pure functions, no I/O.
 * Implemented in ./router.ts (decideInbound) and ./silence.ts (classifyReply).
 */

// ───────── inbound routing (what to do with a new input while the bot may be busy) ─────────

export type InboundKind =
  | "user" // a human message
  | "wakeup" // a scheduled timer fired
  | "job_done"; // a background job settled

export interface BusyState {
  /** a turn (model stream or tool execution) is in progress */
  running: boolean;
  /** background jobs owned by this bot that are still running */
  activeJobs: number;
  /** context compaction holds the session lock */
  compacting: boolean;
}

/** Per-bot setting for human messages that arrive while busy. */
export type BusyInputMode = "steer" | "queue" | "interrupt";

export type InboundAction =
  | "prompt" // idle: start a new turn
  | "steer" // inject at the next tool boundary of the running turn
  | "follow_up" // run as a new turn after the current one ends
  | "abort_then_prompt" // abort the running turn, then start a new turn
  | "defer"; // wakeup only: do not inject now, retry when idle

export interface InboundDecision {
  action: InboundAction;
  /** set when the configured mode was downgraded (e.g. interrupt -> queue) */
  demotedFrom?: BusyInputMode;
  /** short machine-readable reason, used in logs and tests */
  reason: string;
}

// ───────── silence (the bot's legal way to say nothing) ─────────

/**
 * interactive: the reply answers a human message. Silence only if the WHOLE reply is the marker.
 * autonomous: reply to a wakeup / job_done turn. Marker may also be the first or last line,
 *             or the reply may start with "[SILENT]".
 */
export type Lane = "interactive" | "autonomous";

/**
 * deliver: show the reply to the user.
 * silent:  swallow it (keep only a folded activity record).
 * empty:   blank reply — NOT silence, it is a failure path the caller must handle (retry / error).
 */
export type SilenceVerdict = "deliver" | "silent" | "empty";
