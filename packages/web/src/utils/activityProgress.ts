import { useEffect, useRef, useState } from "react";

/** Minimum duration (ms) a phrase must stay on screen to avoid flicker. */
export const MIN_PHRASE_DURATION_MS = 700;

/** Seconds before elapsed time is appended to the activity line. */
export const ELAPSED_THRESHOLD_SEC = 20;
/** Thinking shows its clock sooner: a long silent think is where the owner wonders if it stalled. */
export const THINKING_ELAPSED_THRESHOLD_SEC = 10;

/**
 * Formats elapsed seconds into Chinese format.
 * Examples:
 *   20 -> "20秒"
 *   65 -> "1分05秒"
 *   120 -> "2分00秒"
 *   3665 -> "1小时01分05秒"
 */
export function formatElapsed(seconds: number): string {
  const totalSec = Math.max(0, Math.floor(seconds));
  if (totalSec < 60) {
    return `${totalSec}秒`;
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  const secPadded = String(s).padStart(2, "0");
  if (m < 60) {
    return `${m}分${secPadded}秒`;
  }
  const h = Math.floor(m / 60);
  const minPadded = String(m % 60).padStart(2, "0");
  return `${h}小时${minPadded}分${secPadded}秒`;
}

/**
 * Combines an activity phrase with elapsed time once elapsed seconds reach the threshold.
 * If phrase is null (typing dots), returns null.
 */
export function formatActivityText(
  phrase: string | null,
  elapsedSeconds: number,
  thresholdSec: number = ELAPSED_THRESHOLD_SEC,
): string | null {
  if (phrase === null) return null;
  if (elapsedSeconds >= thresholdSec) {
    return `${phrase} · ${formatElapsed(elapsedSeconds)}`;
  }
  return phrase;
}

/**
 * Pure throttle state machine for activity phrases.
 * Enforces that whenever a non-null phrase is displayed, it stays on screen
 * for at least minDurationMs before being replaced by a subsequent phrase or null.
 */
export class ActivityThrottle {
  private readonly minDurationMs: number;
  private currentPhrase: string | null = null;
  private displayedAt = 0;
  /** null is a real pending value (tools finished -> typing dots), hence the flag. */
  private pendingPhrase: string | null = null;
  private hasPending = false;

  constructor(options?: { minDurationMs?: number }) {
    this.minDurationMs = options?.minDurationMs ?? MIN_PHRASE_DURATION_MS;
  }

  public get current(): string | null {
    return this.currentPhrase;
  }

  public get pending(): string | null {
    return this.pendingPhrase;
  }

  public get waiting(): boolean {
    return this.hasPending;
  }

  /**
   * Submits a new raw phrase at timestamp `nowMs`.
   * Returns the phrase that should currently be displayed.
   */
  public push(phrase: string | null, nowMs: number): string | null {
    if (phrase === this.currentPhrase) {
      this.clearPending();
      return this.currentPhrase;
    }

    if (this.currentPhrase === null) {
      // Nothing shown yet: display the next phrase immediately.
      this.currentPhrase = phrase;
      this.displayedAt = nowMs;
      this.clearPending();
      return this.currentPhrase;
    }

    const elapsed = nowMs - this.displayedAt;
    if (elapsed >= this.minDurationMs) {
      // Current phrase has met minimum display time: switch immediately.
      this.currentPhrase = phrase;
      this.displayedAt = nowMs;
      this.clearPending();
      return this.currentPhrase;
    }

    // Must wait for minimum display time: queue as pending.
    this.pendingPhrase = phrase;
    this.hasPending = true;
    return this.currentPhrase;
  }

  /**
   * Checks if a pending phrase can now be promoted at timestamp `nowMs`.
   * Returns remaining ms until promotion if still waiting, or 0 if promoted / nothing pending.
   */
  public tick(nowMs: number): { promoted: boolean; remainingMs: number } {
    if (!this.hasPending) {
      return { promoted: false, remainingMs: 0 };
    }

    const elapsed = nowMs - this.displayedAt;
    if (elapsed >= this.minDurationMs) {
      this.currentPhrase = this.pendingPhrase;
      this.displayedAt = nowMs;
      this.clearPending();
      return { promoted: true, remainingMs: 0 };
    }

    return { promoted: false, remainingMs: this.minDurationMs - elapsed };
  }

  public reset(): void {
    this.currentPhrase = null;
    this.displayedAt = 0;
    this.clearPending();
  }

  private clearPending(): void {
    this.pendingPhrase = null;
    this.hasPending = false;
  }
}

/**
 * React hook managing activity phrase throttling (>=700ms per phrase)
 * and elapsed time tracking (appended once it reaches `elapsedThresholdSec`).
 * `runKey` (the bot id) restarts the elapsed clock when the conversation changes.
 */
export function useActivityProgress(
  rawPhrase: string | null,
  isRunning: boolean,
  runKey: string = "",
  elapsedThresholdSec: number = ELAPSED_THRESHOLD_SEC,
): { text: string | null; elapsed: number } {
  const throttleRef = useRef<ActivityThrottle>(new ActivityThrottle());
  const [displayedPhrase, setDisplayedPhrase] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const turnStartRef = useRef<number | null>(null);

  // Turn start/stop and the once-a-second elapsed clock.
  useEffect(() => {
    throttleRef.current.reset();
    setDisplayedPhrase(null);
    setElapsedSeconds(0);
    turnStartRef.current = null;
    if (!isRunning) return;

    turnStartRef.current = Date.now();
    let interval: ReturnType<typeof setInterval> | undefined;
    const updateElapsed = (): void => {
      if (turnStartRef.current !== null) {
        setElapsedSeconds(Math.floor((Date.now() - turnStartRef.current) / 1000));
      }
    };
    const syncVisibility = (): void => {
      if (interval !== undefined) clearInterval(interval);
      interval = undefined;
      if (!document.hidden) {
        updateElapsed();
        interval = setInterval(updateElapsed, 1000);
      }
    };
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      if (interval !== undefined) clearInterval(interval);
    };
  }, [isRunning, runKey]);

  // Throttle phrase updates so each one stays on screen for at least 700 ms.
  useEffect(() => {
    if (!isRunning) return;

    const now = Date.now();
    setDisplayedPhrase(throttleRef.current.push(rawPhrase, now));
    if (!throttleRef.current.waiting) return;

    const check = throttleRef.current.tick(now);
    if (check.promoted) {
      setDisplayedPhrase(throttleRef.current.current);
      return;
    }
    const timer = setTimeout(() => {
      if (throttleRef.current.tick(Date.now()).promoted) {
        setDisplayedPhrase(throttleRef.current.current);
      }
    }, Math.max(0, check.remainingMs));
    return () => clearTimeout(timer);
  }, [rawPhrase, isRunning]);

  return {
    text: formatActivityText(displayedPhrase, elapsedSeconds, elapsedThresholdSec),
    elapsed: elapsedSeconds,
  };
}
