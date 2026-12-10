import { randomUUID } from "node:crypto";

/**
 * Structured sink for run timing logs. Core never imports a logger: the server
 * passes Fastify's pino logger through this narrow interface.
 */
export interface RunLogSink {
  info(fields: Record<string, unknown>, msg: string): void;
}

/** What started the turn. */
export type RunTrigger = "chat" | "wakeup" | "job" | "room" | "ask";

/** Token counts of one model call, added up per run. */
export interface RunUsage {
  input: number;
  cacheRead: number;
  output: number;
}

/**
 * How a run ended. `silent` means the turn finished without anything visible
 * (a NO_REPLY wakeup, a suppressed reply, or an empty assistant message).
 */
export type RunOutcome = "success" | "error" | "aborted" | "silent";

/** What the caller can observe; `silent` is derived from the absence of output. */
export type RunOutcomeHint = Exclude<RunOutcome, "silent">;

export interface RunLoggerOptions {
  botId: string;
  /** Rooms only; attached to every field set. */
  roomId?: string;
  /** Trigger used for a turn that pi starts without a submitted prompt. */
  defaultTrigger: RunTrigger;
  log?: RunLogSink;
  /** Monotonic clock in milliseconds. Default: performance.now */
  monotonic?: () => number;
  /** Wall clock (epoch ms) for the `at` field. Default: Date.now */
  now?: () => number;
  /** Run id factory. Default: crypto.randomUUID */
  newRunId?: () => string;
  /**
   * Hold `run.first_response` until the turn is known to be deliverable. Rooms
   * need this: the room runtime buffers the reply and may drop it as NO_REPLY.
   */
  deferFirstResponse?: boolean;
}

interface Run {
  runId: string;
  trigger: RunTrigger;
  /** A group turn in a shared session; else the logger's own roomId, if any. */
  roomId: string | undefined;
  /** Monotonic start (prompt submission). */
  startedAt: number;
  /** Monotonic first execution; undefined while the run waits behind a busy turn. */
  executionAt: number | undefined;
  /** Monotonic first visible output. */
  firstResponseAt: number | undefined;
  aborted: boolean;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  modelCalls: number;
}

const RUN_LOG_STARTED = "run.started";
const RUN_LOG_FIRST_RESPONSE = "run.first_response";
const RUN_LOG_FINISHED = "run.finished";

/** Whole milliseconds, never negative (a fake clock may step backwards). */
function elapsedMs(value: number): number {
  return Math.max(0, Math.round(value));
}

/**
 * Times one agent turn per run and emits exactly one `run.started` /
 * optional `run.first_response` / one `run.finished` set.
 *
 * Runs are delimited by pi's turn boundary, not by the caller: a steer inside a
 * running turn belongs to the same run, while a follow-up that pi executes as
 * its own turn becomes a new run. Nothing here inspects prompt, reply or tool
 * content — only "was anything visible emitted".
 */
export class RunLogger {
  private readonly botId: string;
  private readonly roomId: string | undefined;
  private readonly defaultTrigger: RunTrigger;
  private readonly log: RunLogSink | undefined;
  private readonly monotonic: () => number;
  private readonly now: () => number;
  private readonly newRunId: () => string;
  private readonly deferFirstResponse: boolean;
  private active: Run | undefined;
  private readonly queued: Run[] = [];

  constructor(options: RunLoggerOptions) {
    this.botId = options.botId;
    this.roomId = options.roomId;
    this.defaultTrigger = options.defaultTrigger;
    this.log = options.log;
    this.monotonic = options.monotonic ?? ((): number => performance.now());
    this.now = options.now ?? Date.now;
    this.newRunId = options.newRunId ?? ((): string => randomUUID());
    this.deferFirstResponse = options.deferFirstResponse === true;
  }

  /**
   * A prompt was handed to pi. `queued` = it waits behind a running turn.
   * Returns the run id so a failed submission can close exactly its own run.
   * `roomId`: a group turn run in a shared session.
   */
  begin(trigger: RunTrigger, queued = false, roomId?: string): string {
    const run = this.newRun(trigger, roomId);
    this.emitStarted(run);
    if (queued || this.active !== undefined) {
      this.queued.push(run);
      return run.runId;
    }
    // Nothing is waiting ahead of it, so there is no pre-run wait to measure.
    run.executionAt = run.startedAt;
    this.active = run;
    return run.runId;
  }

  /** pi reported `agent_start` for the turn that is now executing. */
  turnStarted(): void {
    let run = this.active;
    if (run === undefined) {
      run = this.queued.shift();
      if (run === undefined) {
        // A turn pi started on its own (retry, compaction follow-up): attribute
        // it to the session's default trigger rather than dropping the timing.
        run = this.newRun(this.defaultTrigger);
        this.emitStarted(run);
      }
      this.active = run;
    }
    if (run.executionAt === undefined) run.executionAt = this.monotonic();
  }

  /** Visible assistant text or a visible card reached the client. */
  visible(): void {
    const run = this.active;
    if (run === undefined || run.firstResponseAt !== undefined) return;
    run.firstResponseAt = this.monotonic();
    if (!this.defers(run)) this.emitFirstResponse(run);
  }

  /** The running turn is a group turn (its reply may be dropped as NO_REPLY). */
  inRoom(): boolean {
    return this.active?.roomId !== undefined;
  }

  /** One model call of the running turn; its tokens are reported with `run.finished`. */
  addUsage(usage: RunUsage): void {
    const run = this.active;
    if (run === undefined) return;
    run.inputTokens += usage.input;
    run.cacheReadTokens += usage.cacheRead;
    run.outputTokens += usage.output;
    run.modelCalls += 1;
  }

  /** The running turn settled. No-op when there is no run to close. */
  end(outcome: RunOutcome): void {
    const run = this.active;
    if (run === undefined) return;
    this.active = undefined;
    const final: RunOutcome = run.aborted
      ? "aborted"
      : outcome === "success" && run.firstResponseAt === undefined
        ? "silent"
        : outcome;
    // A deferred run only confirms its first response once the turn is known to
    // be deliverable; a silent or aborted one never becomes visible.
    if (this.defers(run) && final === "success" && run.firstResponseAt !== undefined) {
      this.emitFirstResponse(run);
    }
    this.emitFinished(run, final);
  }

  /**
   * A submitted prompt never reached pi (it threw before any turn started), so
   * that run is closed now instead of waiting for an agent_settled that will
   * never arrive. Never touches a different run.
   */
  fail(runId: string, outcome: RunOutcomeHint): void {
    const active = this.active;
    if (active !== undefined && active.runId === runId) {
      this.active = undefined;
      this.finish(active, outcome);
      return;
    }
    const index = this.queued.findIndex((run) => run.runId === runId);
    if (index === -1) return;
    const [queued] = this.queued.splice(index, 1);
    if (queued !== undefined) this.finish(queued, outcome);
  }

  /**
   * Abort was requested: the running turn ends as aborted, and queued follow-up
   * runs are closed now because pi will never execute them.
   */
  abort(): void {
    if (this.active !== undefined) this.active.aborted = true;
    for (const run of this.queued.splice(0)) this.finish(run, "aborted");
  }

  /** A group reply is buffered by the room runtime and may be dropped as NO_REPLY. */
  private defers(run: Run): boolean {
    return this.deferFirstResponse || run.roomId !== undefined;
  }

  private newRun(trigger: RunTrigger, roomId?: string): Run {
    return {
      runId: this.newRunId(),
      trigger,
      roomId: roomId ?? this.roomId,
      startedAt: this.monotonic(),
      executionAt: undefined,
      firstResponseAt: undefined,
      aborted: false,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      modelCalls: 0,
    };
  }

  private identity(run: Run): Record<string, unknown> {
    return {
      runId: run.runId,
      trigger: run.trigger,
      botId: this.botId,
      ...(run.roomId !== undefined ? { roomId: run.roomId } : {}),
    };
  }

  private emitStarted(run: Run): void {
    this.emit(RUN_LOG_STARTED, { ...this.identity(run), at: this.now() });
  }

  private emitFirstResponse(run: Run): void {
    if (run.firstResponseAt === undefined) return;
    this.emit(RUN_LOG_FIRST_RESPONSE, {
      ...this.identity(run),
      firstResponseMs: elapsedMs(run.firstResponseAt - run.startedAt),
    });
  }

  /** Close a run that never reaches the normal settle path (abort, failed submit). */
  private finish(run: Run, outcome: RunOutcomeHint): void {
    const final: RunOutcome =
      outcome === "success" && run.firstResponseAt === undefined ? "silent" : outcome;
    this.emitFinished(run, final);
  }

  private emitFinished(run: Run, final: RunOutcome): void {
    const finishedAt = this.monotonic();
    const fields: Record<string, unknown> = {
      ...this.identity(run),
      outcome: final,
      totalMs: elapsedMs(finishedAt - run.startedAt),
      inputTokens: run.inputTokens,
      cacheReadTokens: run.cacheReadTokens,
      outputTokens: run.outputTokens,
      modelCalls: run.modelCalls,
    };
    // A run that never executed has no wall time to report; omit the field
    // instead of logging a zero that would look like an instant turn.
    if (run.executionAt !== undefined) {
      fields["executionWallMs"] = elapsedMs(finishedAt - run.executionAt);
    }
    this.emit(RUN_LOG_FINISHED, fields);
  }

  private emit(msg: string, fields: Record<string, unknown>): void {
    this.log?.info(fields, msg);
  }
}
