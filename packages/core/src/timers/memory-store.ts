import type { Timer, TimerStore } from "./types.js";

function clone(timer: Timer): Timer {
  return timer.days === undefined ? { ...timer } : { ...timer, days: [...timer.days] };
}

function compareTimers(a: Timer, b: Timer): number {
  if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * In-memory TimerStore for tests and single-process defaults. Timers are
 * cloned on the way in and out so callers cannot mutate stored state.
 */
export class MemoryTimerStore implements TimerStore {
  private readonly timers = new Map<string, Timer>();

  async insert(timer: Timer): Promise<void> {
    if (this.timers.has(timer.id)) {
      throw new Error(`timer already exists: ${timer.id}`);
    }
    this.timers.set(timer.id, clone(timer));
  }

  async get(id: string): Promise<Timer | undefined> {
    const timer = this.timers.get(id);
    return timer === undefined ? undefined : clone(timer);
  }

  async listPendingDue(now: number): Promise<Timer[]> {
    return [...this.timers.values()]
      .filter((timer) => timer.status === "pending" && timer.dueAt <= now)
      .sort(compareTimers)
      .map(clone);
  }

  async listByBot(botId: string): Promise<Timer[]> {
    return [...this.timers.values()]
      .filter((timer) => timer.botId === botId)
      .sort(compareTimers)
      .map(clone);
  }

  async listAllPending(): Promise<Timer[]> {
    return [...this.timers.values()]
      .filter((timer) => timer.status === "pending")
      .sort(compareTimers)
      .map(clone);
  }

  async update(timer: Timer): Promise<void> {
    if (!this.timers.has(timer.id)) {
      throw new Error(`timer not found: ${timer.id}`);
    }
    this.timers.set(timer.id, clone(timer));
  }

  async delete(id: string): Promise<void> {
    this.timers.delete(id);
  }
}
