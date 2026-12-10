import { randomUUID } from "node:crypto";
import { defaultRoutineName } from "../routine-name.js";
import { DAY_MS, nextDaysSlot, parseDays, weekdayOf } from "./days.js";
import { MAX_DELAY_MS, localClockOf, parseDuration, parseWhen } from "./parse-when.js";
import type { Timer, TimerStore } from "./types.js";

/** One timer that came due, handed to onFire. */
export interface FireBatch {
  botId: string;
  /** the timers in this delivery; the scheduler delivers one per batch today */
  timers: Timer[];
  /** true on the scheduler's own catch-up pass, for timers overdue by more than catchUpGraceMs */
  late: boolean;
  /** scheduler clock when the batch fired; lets a late batch say how late it is */
  firedAt?: number;
}

export interface SchedulerOptions {
  store: TimerStore;
  now(): number;
  /** false while the bot is busy: the whole batch is deferred, nothing consumed (idleOnly) */
  canFire(botId: string): boolean;
  /** A deferred delivery leaves the timer owed without consuming a run or attempt. */
  onFire(batch: FireBatch): Promise<void | "deferred">;
  /** polling interval, default 5000 */
  pollMs?: number;
  /** timers overdue by more than this are delivered once on start, default 120000 */
  catchUpGraceMs?: number;
  /** failed delivery attempts before a timer is marked failed, default 3 */
  maxAttempts?: number;
  /** called once when a batch exhausts its attempts and is marked failed */
  onGiveUp?(batch: FireBatch, error: unknown): void;
}

export interface AddTimerInput {
  botId: string;
  when: string;
  note: string;
  /** duration syntax ("10m", "1h30m"); at least 60 seconds */
  repeat?: string;
  /** weekday set ("1-5", "6,7"; 1 = Monday); needs a local wall-clock `when` */
  days?: string;
  /** stop after this many successful runs; only valid together with repeat */
  maxRuns?: number;
  /** start paused; the timer is listed but never fires until resumed */
  paused?: boolean;
  /** short label; default is the first 20 characters of note */
  name?: string;
}

export type AddTimerResult =
  | { ok: true; timer: Timer }
  | { ok: false; error: string };

export interface UpdateTimerInput {
  note?: string;
  when?: string;
  /** null clears the repeat interval */
  repeat?: string | null;
  /** null clears the weekday set */
  days?: string | null;
  /** null clears the end condition; otherwise stop repeating after this many successful runs */
  maxRuns?: number | null;
  paused?: boolean;
  name?: string;
}

export type UpdateTimerResult =
  | { ok: true; timer: Timer }
  | { ok: false; error: string; notFound?: boolean };

export const DEFAULT_POLL_MS = 5_000;
export const DEFAULT_CATCH_UP_GRACE_MS = 120_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MIN_REPEAT_MS = 60_000;

const BACKOFF_BASE_MS = 30_000;
const BACKOFF_FACTOR = 4;
const LAST_ERROR_MAX = 200;

/** Every weekday: what "每天" means as a calendar day set. */
const EVERY_DAY: readonly number[] = [1, 2, 3, 4, 5, 6, 7];

function clipTimerError(error: unknown): string {
  const text =
    error instanceof Error && error.message.trim() !== ""
      ? error.message.trim()
      : typeof error === "string" && error.trim() !== ""
        ? error.trim()
        : "送达失败";
  return text.length <= LAST_ERROR_MAX ? text : `${text.slice(0, LAST_ERROR_MAX - 1)}…`;
}

function parseRepeat(input: string): { ok: true; ms: number } | { ok: false; error: string } {
  const repeat = parseDuration(input);
  if (!repeat.ok) {
    return {
      ok: false,
      error: `重复间隔无法识别："${input}"。支持 90m、2h、1d、1h30m 这类写法`,
    };
  }
  if (repeat.ms < MIN_REPEAT_MS) {
    return { ok: false, error: "重复间隔至少为 60 秒" };
  }
  if (repeat.ms > MAX_DELAY_MS) {
    return { ok: false, error: "重复间隔不能超过 30 天" };
  }
  return { ok: true, ms: repeat.ms };
}

function checkMaxRuns(maxRuns: number): string | undefined {
  return Number.isInteger(maxRuns) && maxRuns >= 1 ? undefined : "maxRuns 必须是正整数";
}

/**
 * A routine that stopped because it had used up its runs. It is not pending any
 * more, but the owner may still want to give it more runs or move it, so update
 * accepts it and puts it back on the schedule.
 */
function usedUpMaxRuns(timer: Timer): boolean {
  return timer.status === "fired" && timer.maxRuns !== undefined && timer.runs >= timer.maxRuns;
}

function compareTimers(a: Timer, b: Timer): number {
  if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export class Scheduler {
  private readonly store: TimerStore;
  private readonly now: () => number;
  private readonly canFire: (botId: string) => boolean;
  private readonly fireHandler: (batch: FireBatch) => Promise<void | "deferred">;
  private readonly pollMs: number;
  private readonly catchUpGraceMs: number;
  private readonly maxAttempts: number;
  private readonly onGiveUp: ((batch: FireBatch, error: unknown) => void) | undefined;

  private busy = false;
  private interval: ReturnType<typeof setInterval> | undefined;
  private starting = false;
  private stopRequested = false;
  private lastCreatedAt = 0;

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.now = options.now;
    this.canFire = options.canFire;
    this.fireHandler = options.onFire;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.catchUpGraceMs = options.catchUpGraceMs ?? DEFAULT_CATCH_UP_GRACE_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.onGiveUp = options.onGiveUp;
  }

  async add(input: AddTimerInput): Promise<AddTimerResult> {
    const now = this.now();
    const when = parseWhen(input.when, now);
    if (!when.ok) {
      return when;
    }

    let repeatMs: number | undefined;
    if (input.repeat !== undefined) {
      const repeat = parseRepeat(input.repeat);
      if (!repeat.ok) {
        return repeat;
      }
      repeatMs = repeat.ms;
    }

    let days: number[] | undefined;
    if (input.days !== undefined && input.days.trim() !== "") {
      const parsed = parseDays(input.days);
      if (!parsed.ok) {
        return parsed;
      }
      days = parsed.days;
      if (localClockOf(input.when) === undefined) {
        return { ok: false, error: "使用 days 时请用本地时间 at（例如 2026-10-30 09:00）" };
      }
      if (repeatMs !== undefined && repeatMs !== DAY_MS) {
        return { ok: false, error: "使用 days 时重复间隔只能是 1d（每天）" };
      }
      repeatMs = DAY_MS;
      if (!days.includes(weekdayOf(new Date(when.at)))) {
        return { ok: false, error: "at 的星期不在 days 里" };
      }
    }
    // A 1d repeat that starts at a clock time means "每天这个钟点", which is a
    // calendar day and not a fixed 24 hours: 24 hours drift an hour across DST
    // and keep the lateness of one run forever. A relative start ("in 1d") has
    // no wall clock to hold on to and stays an interval.
    if (days === undefined && repeatMs === DAY_MS && localClockOf(input.when) !== undefined) {
      days = [...EVERY_DAY];
    }

    if (input.maxRuns !== undefined) {
      if (repeatMs === undefined) {
        return { ok: false, error: "maxRuns 只能与 repeat 一起使用" };
      }
      const error = checkMaxRuns(input.maxRuns);
      if (error !== undefined) {
        return { ok: false, error };
      }
    }

    const timer: Timer = {
      id: randomUUID(),
      botId: input.botId,
      dueAt: when.at,
      note: input.note,
      createdAt: this.nextCreatedAt(now),
      status: "pending",
      attempts: 0,
      runs: 0,
    };
    if (repeatMs !== undefined) {
      timer.repeatMs = repeatMs;
    }
    if (days !== undefined) {
      timer.days = days;
      timer.calendarAnchorAt = when.at;
    }
    if (input.maxRuns !== undefined) {
      timer.maxRuns = input.maxRuns;
    }
    if (input.paused === true) {
      timer.paused = true;
    }
    const name = input.name?.trim();
    timer.name = name !== undefined && name !== "" ? name : defaultRoutineName(input.note);

    await this.store.insert(timer);
    return { ok: true, timer: { ...timer, ...(days !== undefined ? { days: [...days] } : {}) } };
  }

  /**
   * Two routines created in the same millisecond still fire in creation order:
   * the stores order due timers by dueAt and then by createdAt, so the stamp has
   * to be unique. It is handed out here, the one place that knows the order, and
   * can sit a millisecond ahead of the clock when several land together.
   */
  private nextCreatedAt(now: number): number {
    const stamp = Math.max(now, this.lastCreatedAt + 1);
    this.lastCreatedAt = stamp;
    return stamp;
  }

  async update(id: string, input: UpdateTimerInput): Promise<UpdateTimerResult> {
    const now = this.now();
    const timer = await this.store.get(id);
    if (timer === undefined || (timer.status !== "pending" && !usedUpMaxRuns(timer))) {
      return { ok: false, error: "没有这条待处理的定时任务", notFound: true };
    }

    let note = timer.note;
    if (input.note !== undefined) {
      note = input.note.trim();
      if (note === "") {
        return { ok: false, error: "note 不能为空" };
      }
    }

    let dueAt = timer.dueAt;
    if (input.when !== undefined) {
      const when = parseWhen(input.when, now);
      if (!when.ok) {
        return when;
      }
      dueAt = when.at;
    }

    let repeatMs = timer.repeatMs;
    if (input.repeat !== undefined) {
      if (input.repeat === null) {
        repeatMs = undefined;
      } else {
        const repeat = parseRepeat(input.repeat);
        if (!repeat.ok) {
          return repeat;
        }
        repeatMs = repeat.ms;
      }
    }

    let days = timer.days !== undefined ? [...timer.days] : undefined;
    if (input.days !== undefined) {
      if (input.days === null) {
        days = undefined;
      } else {
        const parsed = parseDays(input.days);
        if (!parsed.ok) {
          return parsed;
        }
        days = parsed.days;
      }
    }

    // Clearing the repeat clears the day set too, unless the owner set it in the
    // same request (the settings page sends every: null together with days: "1-7").
    if (input.repeat === null && input.days === undefined) {
      days = undefined;
    }
    // An explicit 1d repeat is a calendar day here too, like in add().
    if (days === undefined && repeatMs === DAY_MS && input.repeat !== undefined && input.repeat !== null) {
      days = [...EVERY_DAY];
    }
    if (days !== undefined) {
      if (input.when !== undefined && localClockOf(input.when) === undefined) {
        return { ok: false, error: "使用 days 时请用本地时间 at（例如 2026-10-30 09:00）" };
      }
      if (repeatMs !== undefined && repeatMs !== DAY_MS) {
        return { ok: false, error: "使用 days 时重复间隔只能是 1d（每天）" };
      }
      repeatMs = DAY_MS;
      if (!days.includes(weekdayOf(new Date(dueAt)))) {
        dueAt = nextDaysSlot(input.when === undefined ? timer.calendarAnchorAt ?? dueAt : dueAt, days, now);
      }
    }

    let maxRuns = timer.maxRuns;
    if (input.maxRuns !== undefined) {
      if (input.maxRuns === null) {
        maxRuns = undefined;
      } else {
        const error = checkMaxRuns(input.maxRuns);
        if (error !== undefined) {
          return { ok: false, error };
        }
        maxRuns = input.maxRuns;
      }
    }
    if (maxRuns !== undefined && repeatMs === undefined) {
      return { ok: false, error: "maxRuns 只能与 repeat 一起使用" };
    }

    const next: Timer = { ...timer, note, dueAt, attempts: 0 };
    if (repeatMs === undefined) {
      delete next.repeatMs;
    } else {
      next.repeatMs = repeatMs;
    }
    if (days === undefined || days.length === 0) {
      delete next.days;
      delete next.calendarAnchorAt;
    } else {
      next.days = [...days];
      next.calendarAnchorAt = input.when === undefined ? timer.calendarAnchorAt ?? dueAt : dueAt;
    }
    if (maxRuns === undefined) {
      delete next.maxRuns;
    } else {
      next.maxRuns = maxRuns;
    }
    if (input.paused === undefined) {
      // keep the stored pause flag
    } else if (input.paused) {
      next.paused = true;
    } else {
      delete next.paused;
    }
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name === "") {
        return { ok: false, error: "name 不能为空" };
      }
      next.name = name;
    }
    // Moving or extending a finished routine puts it back on the schedule. The run
    // count stays: it is how often the routine really ran, so raising maxRuns from
    // 1 to 3 after one run leaves two more.
    const rescheduled =
      input.when !== undefined ||
      input.repeat !== undefined ||
      input.days !== undefined ||
      input.maxRuns !== undefined;
    if (usedUpMaxRuns(timer) && rescheduled) {
      next.status = "pending";
    }

    await this.store.update(next);
    return { ok: true, timer: { ...next, ...(next.days !== undefined ? { days: [...next.days] } : {}) } };
  }

  async cancel(id: string): Promise<boolean> {
    const timer = await this.store.get(id);
    if (timer === undefined || timer.status !== "pending") {
      return false;
    }
    await this.store.update({ ...timer, status: "cancelled" });
    return true;
  }

  async list(botId: string): Promise<Timer[]> {
    return this.store.listByBot(botId);
  }

  async get(id: string): Promise<Timer | undefined> {
    return this.store.get(id);
  }

  /** Drive one poll. Safe to call concurrently: a tick that overlaps returns immediately. */
  async tick(): Promise<void> {
    await this.runExclusive(async () => {
      await this.processDue(this.now(), false);
    });
  }

  /**
   * Start polling. A catch-up pass runs first: timers overdue by more than
   * catchUpGraceMs are delivered once, flagged late, instead of being replayed
   * slot by slot. Timers overdue by less wait for the first regular poll.
   */
  async start(): Promise<void> {
    if (this.interval !== undefined || this.starting) {
      return;
    }
    this.starting = true;
    this.stopRequested = false;
    try {
      await this.runExclusive(async () => {
        await this.migrateDailyRepeats();
        await this.processDue(this.now(), true);
      });
      if (this.stopRequested) {
        return;
      }
      this.interval = setInterval(() => {
        // A storage failure in background polling must not crash the process;
        // onFire failures are handled inside tick(). The next poll retries.
        return this.tick().catch(() => undefined);
      }, this.pollMs);
    } finally {
      this.starting = false;
    }
  }

  stop(): void {
    this.stopRequested = true;
    if (this.interval !== undefined) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
  }

  /**
   * Rows written while "每天" was still a 24-hour repeat get the seven-day set at
   * load, so an existing routine stops drifting across DST. The due time is left
   * alone: the next run is the same instant it was before.
   */
  private async migrateDailyRepeats(): Promise<void> {
    for (const timer of await this.store.listAllPending()) {
      if (timer.repeatMs !== DAY_MS) continue;
      if (timer.days !== undefined && timer.days.length > 0) continue;
      await this.store.update({ ...timer, days: [...EVERY_DAY], calendarAnchorAt: timer.calendarAnchorAt ?? timer.dueAt });
    }
  }

  private async runExclusive(task: () => Promise<void>): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      await task();
    } finally {
      this.busy = false;
    }
  }

  private async processDue(now: number, catchUp: boolean): Promise<void> {
    const due = (await this.store.listPendingDue(now)).filter((timer) => timer.paused !== true);
    const selected = catchUp
      ? due.filter((timer) => now - timer.dueAt > this.catchUpGraceMs)
      : due;
    await this.fireGroups(selected, now, catchUp);
  }

  private async fireGroups(
    timers: Timer[],
    now: number,
    late: boolean,
  ): Promise<void> {
    const groups = new Map<string, Timer[]>();
    for (const timer of timers) {
      const group = groups.get(timer.botId);
      if (group === undefined) {
        groups.set(timer.botId, [timer]);
      } else {
        group.push(timer);
      }
    }

    for (const botId of [...groups.keys()].sort()) {
      const group = groups.get(botId);
      if (group === undefined) {
        continue;
      }
      group.sort(compareTimers);
      for (const candidate of group) {
        if (!this.canFire(botId)) {
          // idleOnly: leave remaining timers untouched (including dueAt and attempts).
          break;
        }
        // A previous batch of this same tick may have deleted, cancelled or paused
        // this routine from its run; re-read instead of trusting the snapshot.
        const timer = await this.store.get(candidate.id);
        if (timer === undefined || timer.status !== "pending" || timer.paused === true || timer.dueAt > now) {
          continue;
        }
        const batch: FireBatch = {
          botId,
          timers: [timer],
          late,
          firedAt: now,
        };
        await this.fireBatch(batch, now);
      }
    }
  }

  private async fireBatch(batch: FireBatch, now: number): Promise<void> {
    try {
      if (await this.fireHandler(batch) === "deferred") return;
    } catch (error) {
      let gaveUp = false;
      const message = clipTimerError(error);
      for (const timer of batch.timers) {
        const next = await this.applyToCurrent(timer, (current) =>
          current.dueAt === timer.dueAt ? this.applyFailure(current, now, message) : current,
        );
        if (next?.status === "failed") gaveUp = true;
      }
      // Last attempt failed: tell the owner instead of dropping the wakeup silently.
      if (gaveUp) {
        try {
          this.onGiveUp?.(batch, error);
        } catch {
          // A broken notice must not affect timer bookkeeping.
        }
      }
      return;
    }
    for (const timer of batch.timers) {
      await this.applyToCurrent(timer, (current) => this.applySuccess(timer, current, now));
    }
  }

  /**
   * Bookkeeping runs after the delivery finished, and the owner may have
   * deleted, cancelled, paused or rescheduled the routine while it ran. Re-read
   * the row and leave a timer that is no longer pending alone, so a finished run
   * never revives a routine the owner cancelled or paused.
   */
  private async applyToCurrent(
    fired: Timer,
    mutate: (current: Timer) => Timer,
  ): Promise<Timer | undefined> {
    const current = await this.store.get(fired.id);
    if (current === undefined || current.status !== "pending") return undefined;
    const next = mutate(current);
    await this.store.update(next);
    return next;
  }

  private applySuccess(fired: Timer, current: Timer, now: number): Timer {
    const runs = current.runs + 1;
    const next: Timer = { ...current, runs, attempts: 0, lastFiredAt: now };
    delete next.lastError;
    delete next.lastErrorAt;
    if (current.repeatMs === undefined) {
      // A moved one-shot is still owed its new run.
      if (current.dueAt === fired.dueAt) next.status = "fired";
      return next;
    }
    if (current.maxRuns !== undefined && runs >= current.maxRuns) {
      next.status = "fired";
      return next;
    }
    // Keep an explicit new time, while still honoring a repeat's run limit above.
    if (current.dueAt !== fired.dueAt) return next;
    next.dueAt =
      current.days !== undefined && current.days.length > 0
        ? nextDaysSlot(fired.calendarAnchorAt ?? fired.dueAt, current.days, now)
        : Math.max(now, fired.dueAt) + current.repeatMs;
    return next;
  }

  private applyFailure(timer: Timer, now: number, message: string): Timer {
    const attempts = timer.attempts + 1;
    const next: Timer = { ...timer, attempts, lastError: message, lastErrorAt: now };
    if (timer.days !== undefined && timer.days.length > 0) {
      next.calendarAnchorAt ??= timer.dueAt;
    }
    if (attempts >= this.maxAttempts) {
      next.status = "failed";
      return next;
    }
    next.dueAt = now + this.backoffMs(attempts);
    return next;
  }

  private backoffMs(attempts: number): number {
    // 30s, 2min, 8min, ...
    return BACKOFF_BASE_MS * BACKOFF_FACTOR ** (attempts - 1);
  }
}
