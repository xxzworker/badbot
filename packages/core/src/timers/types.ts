/**
 * Timer contracts. Pure data plus a persistence boundary; the scheduler never
 * assumes how or where timers are stored.
 */

export type TimerStatus = "pending" | "fired" | "cancelled" | "failed";

export interface Timer {
  id: string;
  botId: string;
  /** epoch milliseconds */
  dueAt: number;
  /** Original calendar clock, independent of retry backoff. */
  calendarAnchorAt?: number;
  note: string;
  /** epoch milliseconds */
  createdAt: number;
  status: TimerStatus;
  /** failed delivery attempts since the last success */
  attempts: number;
  /** repeat interval; absent for one-shot timers */
  repeatMs?: number;
  /**
   * weekday repeat set (1 = Monday ... 7 = Sunday); when present the next due
   * time is the next allowed weekday at the timer's local wall-clock time
   */
  days?: number[];
  /** stop repeating after this many successful runs; absent means forever */
  maxRuns?: number;
  /** successful runs so far */
  runs: number;
  /** last successful fire, epoch ms */
  lastFiredAt?: number;
  /** last delivery failure; cleared on the next successful fire */
  lastError?: string;
  /** when lastError was set, epoch ms */
  lastErrorAt?: number;
  /** owner-paused: kept and listed, but never due until resumed */
  paused?: boolean;
  /** short label; absent on old rows, filled from note at read time */
  name?: string;
  /** clipped result of the last child run */
  lastResult?: string;
}

/**
 * Async persistence boundary for timers. Implementations may be in-memory
 * (tests, default) or backed by SQLite; no storage details leak through here.
 */
export interface TimerStore {
  insert(timer: Timer): Promise<void>;
  get(id: string): Promise<Timer | undefined>;
  /** pending timers whose dueAt is <= now, oldest due first */
  listPendingDue(now: number): Promise<Timer[]>;
  listByBot(botId: string): Promise<Timer[]>;
  listAllPending(): Promise<Timer[]>;
  update(timer: Timer): Promise<void>;
  delete(id: string): Promise<void>;
}
