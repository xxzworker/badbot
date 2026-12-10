import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BotActivity } from "@pibot/protocol";
import { summarizeToolCall } from "./events.js";

export function activityOf(
  kind: BotActivity["kind"],
  since: number,
  toolName?: string,
  args?: unknown,
): BotActivity {
  return {
    kind,
    label: labelOf(kind, toolName, args),
    since,
  };
}

export function labelOf(kind: BotActivity["kind"], toolName?: string, args?: unknown): string {
  switch (kind) {
    case "received":
      return "已收到";
    case "thinking":
      return "思考中";
    case "replying":
      return "正在回复";
    case "waiting_approval":
      return "等待你确认";
    case "waiting_input":
      return "等你选择";
    case "waiting_bot":
      return "正在等其他助手";
    case "compacting":
      return "正在压缩上下文";
    case "tool": {
      const summary = summarizeToolCall(toolName ?? "tool", args);
      return summary.startsWith("正在") ? summary : `正在运行 ${summary}`;
    }
  }
}

/** Turns recent reasoning into one short status phrase; undefined or a throw keeps "思考中". */
export type ThinkingSummarizer = (reasoning: string, signal: AbortSignal) => Promise<string | undefined>;

/** A thinking phase must last this long before its first status phrase. */
export const NARRATE_AFTER_MS = 3_000;
/** At most one status phrase request per this interval. */
export const NARRATE_EVERY_MS = 6_000;
/** Tail of the reasoning sent to the summarizer. */
export const NARRATE_TAIL_CHARS = 1_500;
/**
 * The status line's contract, shared with the web (`presence.ts` keeps only phrases matching it):
 * 「正在」 plus at most ten Han characters or letters, no punctuation.
 */
const NARRATION_PHRASE = /^正在[\p{Script=Han}A-Za-z0-9]{1,10}$/u;

export interface ThinkingNarration {
  summarize: ThinkingSummarizer;
  /** Receives the thinking activity with a narrated label, off the event path. */
  onUpdate(activity: BotActivity): void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Keep a phrase only if it reads like a status line: 「正在…」, short, no punctuation. */
export function cleanNarration(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const phrase = raw.trim().split("\n")[0]?.replace(/[\p{P}\p{S}\s]/gu, "") ?? "";
  return NARRATION_PHRASE.test(phrase) ? phrase : undefined;
}

/**
 * Derive BotActivity from pi session events. Same kind+label is not re-emitted
 * (throttle). `undefined` means "no broadcast".
 * With `narration`, a long thinking phase gets a model-written label instead of "思考中";
 * the summarizer runs in the background and its result is dropped once the phase ends.
 */
export function createActivityTracker(
  now: () => number = Date.now,
  narration?: ThinkingNarration,
): {
  onPiEvent(event: AgentSessionEvent): BotActivity | null | undefined;
  current(): BotActivity | null;
  dispose(): void;
} {
  let last: BotActivity | null = null;
  /** Between agent_start and agent_settled: a compaction inside a turn hands back to thinking. */
  let inTurn = false;
  const setTimer = narration?.setTimer ?? ((run: () => void, ms: number): unknown => setTimeout(run, ms));
  const clearTimer =
    narration?.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));

  interface Phase {
    reasoning: string;
    /** Reasoning chars received in this phase, and the count when the last request went out. */
    seen: number;
    asked: number;
    askedAt: number | undefined;
    timer: unknown;
    controller: AbortController | undefined;
  }
  let phase: Phase | undefined;

  function endPhase(): void {
    if (phase === undefined) return;
    if (phase.timer !== undefined) clearTimer(phase.timer);
    phase.controller?.abort();
    phase = undefined;
  }

  function schedule(current: Phase): void {
    if (narration === undefined || last === null) return;
    if (current.timer !== undefined || current.controller !== undefined) return;
    if (current.seen === current.asked) return;
    const due = current.askedAt === undefined ? last.since + NARRATE_AFTER_MS : current.askedAt + NARRATE_EVERY_MS;
    current.timer = setTimer(() => {
      current.timer = undefined;
      ask(current);
    }, Math.max(0, due - now()));
  }

  function ask(current: Phase): void {
    if (narration === undefined || phase !== current) return;
    const controller = new AbortController();
    current.controller = controller;
    current.asked = current.seen;
    current.askedAt = now();
    const done = (raw: string | undefined): void => {
      current.controller = undefined;
      if (phase !== current) return;
      const label = cleanNarration(raw);
      if (label !== undefined && last !== null && last.kind === "thinking" && last.label !== label) {
        last = { ...last, label };
        narration.onUpdate(last);
      }
      schedule(current);
    };
    let pending: Promise<string | undefined>;
    try {
      pending = narration.summarize(current.reasoning.slice(-NARRATE_TAIL_CHARS), controller.signal);
    } catch {
      pending = Promise.resolve(undefined);
    }
    pending.then(done, () => done(undefined));
  }

  function commit(next: BotActivity | null): BotActivity | null | undefined {
    if (next === null) {
      endPhase();
      if (last === null) return undefined;
      last = null;
      return null;
    }
    if (last !== null && last.kind === next.kind && last.label === next.label) {
      return undefined;
    }
    // Any new activity is a new phase: a fresh "思考中" after a tool starts its own narration.
    endPhase();
    if (next.kind === "thinking" && narration !== undefined) {
      phase = { reasoning: "", seen: 0, asked: 0, askedAt: undefined, timer: undefined, controller: undefined };
    }
    last = next;
    return next;
  }

  function onPiEvent(event: AgentSessionEvent): BotActivity | null | undefined {
    switch (event.type) {
      case "agent_start":
        inTurn = true;
        return commit(activityOf("thinking", now()));
      case "agent_settled":
        inTurn = false;
        return commit(null);
      case "compaction_start":
        return commit(activityOf("compacting", now()));
      case "compaction_end":
        // Going idle mid-turn hid the status line until the next token, so it blinked off and on.
        return commit(inTurn ? activityOf("thinking", now()) : null);
      case "message_update": {
        const inner = event.assistantMessageEvent;
        if (inner.type === "text_delta" && inner.delta !== "") {
          return commit(activityOf("replying", last?.kind === "replying" ? last.since : now()));
        }
        if (inner.type === "thinking_delta" && phase !== undefined) {
          // Only the tail is ever sent; cap the buffer so a long phase stays cheap.
          phase.reasoning = (phase.reasoning + inner.delta).slice(-NARRATE_TAIL_CHARS * 2);
          phase.seen += inner.delta.length;
          schedule(phase);
        }
        return undefined;
      }
      case "tool_execution_start":
        if (event.toolName === "ask_user" || event.toolName === "request_secret") {
          return commit(activityOf("waiting_input", now()));
        }
        return commit(activityOf("tool", now(), event.toolName, event.args));
      case "tool_execution_end":
        return commit(activityOf("thinking", now()));
      default:
        return undefined;
    }
  }

  return {
    onPiEvent,
    current: () => last,
    dispose: () => {
      endPhase();
      last = null;
      inTurn = false;
    },
  };
}
