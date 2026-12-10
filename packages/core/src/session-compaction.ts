import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { BotActivity, BotId, ServerEvent } from "@pibot/protocol";
import { compactionDividerId } from "./history.js";
import { SessionBusyError } from "./session-busy.js";
import { COMPACTION_RECALL_REMINDER, userAbortError } from "./session-events.js";
import type { PiSessionLike } from "./session-runtime.js";

/**
 * pi announces every compaction check before pibot's summary hook decides it. One that hands the
 * summary to the background, or swaps in a finished one, ends within milliseconds; only a
 * compaction still running after this long shows "正在压缩".
 */
export const COMPACTING_SHOWN_AFTER_MS = 500;

export type PendingBusyCompact = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
  started: boolean;
};

export interface SessionCompactionDeps {
  botId: BotId;
  session: Pick<PiSessionLike, "isStreaming" | "compact" | "sendCustomMessage">;
  now: () => number;
  emitActivity: (next: BotActivity | null | undefined) => void;
  setCompactRequested?: (requested: boolean) => void;
  hasRun: () => boolean;
  isSettlingRun: () => boolean;
  waitOutSettlingRun: () => Promise<void>;
  disposed: () => boolean;
  abortRequested: () => boolean;
}

export interface SessionCompaction {
  isCompacting(): boolean;
  waitWhileCompacting(): Promise<void>;
  onCompactionStart(): void;
  onCompactionEnd(): PendingBusyCompact | undefined;
  handleActivity(event: AgentSessionEvent, nextActivity: BotActivity | null | undefined): void;
  buildCompactedEvent(
    event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
    wasBusyCompact: boolean,
    planReminder: string,
  ): ServerEvent[];
  settleBusyCompact(
    pending: PendingBusyCompact,
    event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
  ): void;
  settlePendingAfterRun(): void;
  compact(): Promise<void>;
  abort(): void;
  dispose(): void;
}

/**
 * Owns compaction lock state, delayed compacting indicator, busy-turn compaction queuing,
 * compaction reminders, and waiter settlement.
 */
export function createSessionCompaction(deps: SessionCompactionDeps): SessionCompaction {
  const { botId, session, now, emitActivity } = deps;
  let compacting = false;
  const compactWaiters: Array<() => void> = [];
  let pendingBusyCompact: PendingBusyCompact | undefined;
  /** The "正在压缩" line, held back until the compaction has run for COMPACTING_SHOWN_AFTER_MS. */
  let compactingShown: ReturnType<typeof setTimeout> | undefined;

  const getPendingBusyCompact = (): PendingBusyCompact | undefined => pendingBusyCompact;

  function setCompacting(value: boolean): void {
    compacting = value;
    if (value || compactWaiters.length === 0) return;
    const waiters = compactWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  function clearCompactRequest(): void {
    deps.setCompactRequested?.(false);
  }

  function rejectPendingBusyCompact(error: unknown): void {
    clearCompactRequest();
    const pending = pendingBusyCompact;
    if (pending === undefined) return;
    pendingBusyCompact = undefined;
    pending.reject(error);
  }

  async function runManualCompact(): Promise<void> {
    setCompacting(true);
    try {
      await session.compact();
    } finally {
      if (!session.isStreaming) setCompacting(false);
    }
  }

  function settlePendingAfterRun(): void {
    const pending = pendingBusyCompact;
    if (pending === undefined || pending.started) return;
    clearCompactRequest();
    pendingBusyCompact = undefined;
    if (deps.disposed() || deps.abortRequested()) {
      pending.reject(userAbortError());
      return;
    }
    queueMicrotask(() => {
      if (deps.disposed() || deps.abortRequested()) {
        pending.reject(userAbortError());
        return;
      }
      if (deps.hasRun() || session.isStreaming || compacting) {
        pending.reject(new SessionBusyError());
        return;
      }
      runManualCompact().then(
        () => pending.resolve(),
        (error: unknown) => pending.reject(error),
      );
    });
  }

  async function waitWhileCompacting(): Promise<void> {
    if (!compacting) return;
    await new Promise<void>((resolve) => {
      compactWaiters.push(resolve);
    });
    // pi decides whether the turn continues right after compaction_end, before any promise
    // continuation runs. Handed to a run that is already settling, a message would sit in pi's
    // queue until some later prompt and then arrive out of order. Let it settle first, so the
    // caller sees an idle session and starts its own turn.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  function onCompactionStart(): void {
    setCompacting(true);
    clearCompactRequest();
    if (pendingBusyCompact !== undefined) pendingBusyCompact.started = true;
  }

  function onCompactionEnd(): PendingBusyCompact | undefined {
    setCompacting(false);
    clearCompactRequest();
    const completed = pendingBusyCompact;
    if (completed !== undefined) pendingBusyCompact = undefined;
    return completed;
  }

  function handleActivity(event: AgentSessionEvent, nextActivity: BotActivity | null | undefined): void {
    if (event.type === "compaction_start" && nextActivity !== undefined) {
      clearTimeout(compactingShown);
      compactingShown = setTimeout(() => {
        compactingShown = undefined;
        emitActivity(nextActivity);
      }, COMPACTING_SHOWN_AFTER_MS);
      return;
    }
    if (event.type === "compaction_end") {
      clearTimeout(compactingShown);
      compactingShown = undefined;
    }
    emitActivity(nextActivity);
  }

  function buildCompactedEvent(
    event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
    wasBusyCompact: boolean,
    planReminder: string,
  ): ServerEvent[] {
    if (event.aborted || event.result === undefined) return [];
    const { tokensBefore, estimatedTokensAfter, firstKeptEntryId } = event.result;
    const reminder =
      planReminder === "" ? COMPACTION_RECALL_REMINDER : `${planReminder}\n\n${COMPACTION_RECALL_REMINDER}`;
    if (session.sendCustomMessage !== undefined) {
      void session.sendCustomMessage(
        { customType: "compaction_reminder", content: reminder, display: false },
        { triggerTurn: false },
      );
    }
    return [
      {
        type: "context.compacted",
        botId,
        at: now(),
        auto: event.reason !== "manual" && !wasBusyCompact,
        tokensBefore,
        ...(estimatedTokensAfter !== undefined ? { tokensAfter: estimatedTokensAfter } : {}),
        dividerId: compactionDividerId(firstKeptEntryId),
      },
    ];
  }

  function settleBusyCompact(
    pending: PendingBusyCompact,
    event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
  ): void {
    if (!event.aborted && event.result !== undefined) {
      pending.resolve();
    } else if (event.aborted) {
      pending.reject(userAbortError());
    } else {
      const message =
        "errorMessage" in event && typeof event.errorMessage === "string"
          ? event.errorMessage
          : "压缩上下文失败";
      pending.reject(new Error(message));
    }
  }

  async function compact(): Promise<void> {
    if (deps.disposed()) {
      throw new Error("会话已关闭");
    }
    if (compacting) {
      throw new SessionBusyError();
    }
    if (pendingBusyCompact !== undefined) {
      return pendingBusyCompact.promise;
    }
    if (deps.isSettlingRun()) {
      await deps.waitOutSettlingRun();
      if (deps.disposed()) throw new Error("会话已关闭");
      if (compacting) throw new SessionBusyError();
      const existing = getPendingBusyCompact();
      if (existing !== undefined) return existing.promise;
    }
    if (!deps.hasRun() && !session.isStreaming) {
      await runManualCompact();
      return;
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pendingBusyCompact = { promise, resolve, reject, started: false };
    deps.setCompactRequested?.(true);
    return promise;
  }

  return {
    isCompacting: () => compacting,
    waitWhileCompacting,
    onCompactionStart,
    onCompactionEnd,
    handleActivity,
    buildCompactedEvent,
    settleBusyCompact,
    settlePendingAfterRun,
    compact,
    abort: () => {
      rejectPendingBusyCompact(userAbortError());
      setCompacting(false);
    },
    dispose: () => {
      rejectPendingBusyCompact(userAbortError());
      setCompacting(false);
      clearTimeout(compactingShown);
      compactingShown = undefined;
    },
  };
}
