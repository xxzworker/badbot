import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY_MS } from "./days.js";
import { MemoryTimerStore } from "./memory-store.js";
import { Scheduler } from "./scheduler.js";
import type { AddTimerInput, FireBatch } from "./scheduler.js";
import type { Timer } from "./types.js";

const START = Date.UTC(2027, 0, 15, 8, 0, 0);
const TEN_MIN = 600_000;

function localAt(
  year: number,
  month: number,
  day: number,
  hour = 9,
  minute = 0,
): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

interface Harness {
  clock: { value: number };
  store: MemoryTimerStore;
  scheduler: Scheduler;
  batches: FireBatch[];
  giveUps: Array<{ batch: FireBatch; error: unknown }>;
  blocked: Set<string>;
  setFire(fn: (batch: FireBatch) => Promise<void | "deferred">): void;
}

function setup(
  options: { pollMs?: number; catchUpGraceMs?: number; maxAttempts?: number } = {},
): Harness {
  const clock = { value: START };
  const store = new MemoryTimerStore();
  const batches: FireBatch[] = [];
  const giveUps: Array<{ batch: FireBatch; error: unknown }> = [];
  const blocked = new Set<string>();
  let fireImpl: (batch: FireBatch) => Promise<void | "deferred"> = async () => undefined;
  const scheduler = new Scheduler({
    store,
    now: () => clock.value,
    canFire: (botId) => !blocked.has(botId),
    onFire: async (batch) => {
      batches.push(batch);
      return fireImpl(batch);
    },
    onGiveUp: (batch, error) => {
      giveUps.push({ batch, error });
    },
    ...options,
  });
  return {
    clock,
    store,
    scheduler,
    batches,
    giveUps,
    blocked,
    setFire(fn) {
      fireImpl = fn;
    },
  };
}

async function add(
  scheduler: Scheduler,
  overrides: Partial<AddTimerInput> = {},
): Promise<Timer> {
  const input: AddTimerInput = {
    botId: overrides.botId ?? "b1",
    when: overrides.when ?? "10m",
    note: overrides.note ?? "wake",
  };
  if (overrides.repeat !== undefined) {
    input.repeat = overrides.repeat;
  }
  if (overrides.maxRuns !== undefined) {
    input.maxRuns = overrides.maxRuns;
  }
  if (overrides.days !== undefined) {
    input.days = overrides.days;
  }
  if (overrides.paused !== undefined) {
    input.paused = overrides.paused;
  }
  const result = await scheduler.add(input);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.timer;
}

let seedSeq = 0;

function makeTimer(overrides: Partial<Timer> = {}): Timer {
  const result: Timer = {
    id: overrides.id ?? `seed-${(seedSeq += 1)}`,
    botId: overrides.botId ?? "b1",
    dueAt: overrides.dueAt ?? START,
    note: overrides.note ?? "note",
    createdAt: overrides.createdAt ?? START - 1_000,
    status: overrides.status ?? "pending",
    attempts: overrides.attempts ?? 0,
    runs: overrides.runs ?? 0,
  };
  if (overrides.repeatMs !== undefined) {
    result.repeatMs = overrides.repeatMs;
  }
  if (overrides.maxRuns !== undefined) {
    result.maxRuns = overrides.maxRuns;
  }
  if (overrides.days !== undefined) {
    result.days = [...overrides.days];
  }
  if (overrides.paused !== undefined) {
    result.paused = overrides.paused;
  }
  return result;
}

async function seed(
  store: MemoryTimerStore,
  overrides: Partial<Timer> = {},
): Promise<Timer> {
  const timer = makeTimer(overrides);
  await store.insert(timer);
  return timer;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Scheduler rescheduling during a tick", () => {
  it("leaves deferred deliveries pending without consuming runs or attempts", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { repeat: "1m", maxRuns: 1 });
    h.clock.value = timer.dueAt;
    h.setFire(async () => "deferred");
    await h.scheduler.tick();
    expect(await h.scheduler.get(timer.id)).toEqual(timer);
    h.setFire(async () => undefined);
    await h.scheduler.tick();
    expect(await h.scheduler.get(timer.id)).toMatchObject({ runs: 1, status: "fired" });
  });

  it("still stops at maxRuns when a repeating timer is moved during delivery", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { repeat: "1h", maxRuns: 1 });
    h.clock.value = timer.dueAt;
    h.setFire(async () => {
      expect((await h.scheduler.update(timer.id, { when: "1h" })).ok).toBe(true);
    });

    await h.scheduler.tick();

    expect(await h.scheduler.get(timer.id)).toMatchObject({ status: "fired", runs: 1 });
    h.clock.value += 3_600_000;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
  });

  it.each([false, true])("preserves a one-shot moved during its own run (failure: %s)", async (fail) => {
    const h = setup();
    const timer = await add(h.scheduler);
    h.clock.value = timer.dueAt;
    h.setFire(async () => {
      expect((await h.scheduler.update(timer.id, { when: "1h" })).ok).toBe(true);
      if (fail) throw new Error("old delivery failed");
    });

    await h.scheduler.tick();

    expect(await h.scheduler.get(timer.id)).toMatchObject({
      status: "pending", dueAt: h.clock.value + 3_600_000, attempts: 0, runs: fail ? 0 : 1,
    });
  });

  it("does not fire a snapshotted timer moved into the future by an earlier run", async () => {
    const h = setup();
    const first = await add(h.scheduler);
    const second = await add(h.scheduler);
    h.clock.value = first.dueAt;
    h.setFire(async (batch) => {
      if (batch.timers[0]?.id === first.id) {
        expect((await h.scheduler.update(second.id, { when: "1h" })).ok).toBe(true);
      }
    });

    await h.scheduler.tick();

    expect(h.batches.map((batch) => batch.timers[0]?.id)).toEqual([first.id]);
    expect(await h.scheduler.get(second.id)).toMatchObject({
      status: "pending", runs: 0, dueAt: h.clock.value + 3_600_000,
    });
  });
});

describe("Scheduler.add", () => {
  it("computes dueAt from a relative when", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", note: "stretch" });
    expect(timer.botId).toBe("b1");
    expect(timer.dueAt).toBe(START + TEN_MIN);
    expect(timer.createdAt).toBe(START);
    expect(timer.note).toBe("stretch");
    expect(timer.status).toBe("pending");
    expect(timer.attempts).toBe(0);
    expect(timer.runs).toBe(0);
    expect(timer.repeatMs).toBeUndefined();
    expect(timer.maxRuns).toBeUndefined();
    expect(await h.store.get(timer.id)).toEqual(timer);
  });

  it("stores repeat and maxRuns", async () => {
    const h = setup();
    const timer = await add(h.scheduler, {
      when: "1h",
      repeat: "10m",
      maxRuns: 3,
    });
    expect(timer.repeatMs).toBe(TEN_MIN);
    expect(timer.maxRuns).toBe(3);
  });

  it("accepts a repeat exactly at the 60 second floor", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      repeat: "60s",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.timer.repeatMs).toBe(60_000);
    }
  });

  it("accepts combined repeat durations", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "1h", repeat: "1h30m" });
    expect(timer.repeatMs).toBe(5_400_000);
  });

  it("rejects an unparseable when", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "soon",
      note: "wake",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("无法识别");
    }
  });

  it("rejects a when below the 10 second floor", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "5s",
      note: "wake",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("10 秒");
    }
  });

  it("rejects a repeat below 60 seconds", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      repeat: "59s",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("60 秒");
    }
  });

  it("rejects an invalid repeat", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      repeat: "every hour",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("重复间隔");
    }
  });

  it("rejects a repeat longer than 30 days", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      repeat: "31d",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("30 天");
    }
  });

  it("rejects maxRuns without repeat", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      maxRuns: 2,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("repeat");
    }
  });

  it("rejects a maxRuns of zero", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      repeat: "10m",
      maxRuns: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("正整数");
    }
  });

  it("rejects a fractional maxRuns", async () => {
    const h = setup();
    const result = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      repeat: "10m",
      maxRuns: 1.5,
    });
    expect(result.ok).toBe(false);
  });

  it("generates unique ids", async () => {
    const h = setup();
    const first = await add(h.scheduler);
    const second = await add(h.scheduler);
    expect(first.id).not.toBe(second.id);
  });
});

describe("Scheduler.cancel and list", () => {
  it("cancels a pending timer", async () => {
    const h = setup();
    const timer = await add(h.scheduler);
    expect(await h.scheduler.cancel(timer.id)).toBe(true);
    expect((await h.store.get(timer.id))?.status).toBe("cancelled");
  });

  it("returns false for an unknown id", async () => {
    const h = setup();
    expect(await h.scheduler.cancel("missing")).toBe(false);
  });

  it("returns false for a timer that already fired", async () => {
    const h = setup();
    const timer = await seed(h.store, { status: "fired" });
    expect(await h.scheduler.cancel(timer.id)).toBe(false);
    expect((await h.store.get(timer.id))?.status).toBe("fired");
  });

  it("lists only the requested bot's timers", async () => {
    const h = setup();
    const mine = await add(h.scheduler, { botId: "b1" });
    await add(h.scheduler, { botId: "b2" });
    const listed = await h.scheduler.list("b1");
    expect(listed.map((entry) => entry.id)).toEqual([mine.id]);
  });

  it("does not fire a cancelled timer", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    await h.scheduler.cancel(timer.id);
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
    expect((await h.store.get(timer.id))?.status).toBe("cancelled");
  });
});

describe("Scheduler.tick batching", () => {
  it("does nothing when no timer is due", async () => {
    const h = setup();
    await add(h.scheduler, { when: "10m" });
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
  });

  it("does not fire a timer that is not due yet", async () => {
    const h = setup();
    await add(h.scheduler, { when: "10m" });
    h.clock.value = START + TEN_MIN - 1;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
  });

  it("fires a due one-shot timer exactly once", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();

    expect(h.batches).toHaveLength(1);
    const batch = h.batches[0];
    expect(batch?.botId).toBe("b1");
    expect(batch?.late).toBe(false);
    expect(batch?.timers.map((entry) => entry.id)).toEqual([timer.id]);

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("fired");
    expect(stored?.runs).toBe(1);
    expect(stored?.attempts).toBe(0);
    expect(stored?.lastFiredAt).toBe(timer.dueAt);

    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
  });

  it("fires same-bot timers one at a time ordered by due time", async () => {
    const h = setup();
    const third = await seed(h.store, { dueAt: START - 100 });
    const first = await seed(h.store, { dueAt: START - 900 });
    const second = await seed(h.store, { dueAt: START - 500 });
    await h.scheduler.tick();

    expect(h.batches).toHaveLength(3);
    expect(h.batches.map((batch) => batch.timers[0]?.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    expect((await h.store.get(first.id))?.status).toBe("fired");
    expect((await h.store.get(second.id))?.status).toBe("fired");
    expect((await h.store.get(third.id))?.status).toBe("fired");
  });

  it("groups due timers by bot and sorts the bots", async () => {
    const h = setup();
    const b2 = await seed(h.store, { botId: "b2", dueAt: START - 100 });
    const b1 = await seed(h.store, { botId: "b1", dueAt: START - 200 });
    await h.scheduler.tick();

    expect(h.batches.map((batch) => batch.botId)).toEqual(["b1", "b2"]);
    expect(h.batches[0]?.timers.map((entry) => entry.id)).toEqual([b1.id]);
    expect(h.batches[1]?.timers.map((entry) => entry.id)).toEqual([b2.id]);
  });

  it("defers a busy bot's whole batch without consuming it", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.clock.value = timer.dueAt;
    h.blocked.add("b1");

    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
    const untouched = await h.store.get(timer.id);
    expect(untouched?.status).toBe("pending");
    expect(untouched?.dueAt).toBe(timer.dueAt);
    expect(untouched?.attempts).toBe(0);
    expect(untouched?.runs).toBe(0);

    h.blocked.delete("b1");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    expect((await h.store.get(timer.id))?.status).toBe("fired");
  });

  it("fires free bots while another bot is busy", async () => {
    const h = setup();
    const busy = await seed(h.store, { botId: "b1", dueAt: START - 100 });
    const free = await seed(h.store, { botId: "b2", dueAt: START - 100 });
    h.blocked.add("b1");
    await h.scheduler.tick();

    expect(h.batches.map((batch) => batch.botId)).toEqual(["b2"]);
    expect((await h.store.get(busy.id))?.status).toBe("pending");
    expect((await h.store.get(free.id))?.status).toBe("fired");
  });

  it("is not reentrant while a tick is in flight", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.clock.value = timer.dueAt;

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let calls = 0;
    h.setFire(async () => {
      calls += 1;
      signalStarted();
      await gate;
    });

    const first = h.scheduler.tick();
    await started;
    const second = h.scheduler.tick();
    await second;
    expect(calls).toBe(1);

    release();
    await first;
    expect(calls).toBe(1);
    expect((await h.store.get(timer.id))?.status).toBe("fired");

    await h.scheduler.tick();
    expect(calls).toBe(1);
  });
});

describe("Scheduler repeating timers", () => {
  it("reschedules a repeating timer from its due time", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "10m" });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.runs).toBe(1);
    expect(stored?.attempts).toBe(0);
    expect(stored?.dueAt).toBe(timer.dueAt + TEN_MIN);
  });

  it("anchors a late repeat to now instead of replaying missed slots", async () => {
    const h = setup();
    const timer = await seed(h.store, {
      dueAt: START - 3 * 3_600_000,
      repeatMs: 3_600_000,
    });
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.runs).toBe(1);
    expect(stored?.dueAt).toBe(START + 3_600_000);
    expect(h.batches).toHaveLength(1);
  });

  it("stops a repeating timer at maxRuns", async () => {
    const h = setup();
    const timer = await add(h.scheduler, {
      when: "10m",
      repeat: "10m",
      maxRuns: 2,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect((await h.store.get(timer.id))?.status).toBe("pending");

    h.clock.value = timer.dueAt + TEN_MIN;
    await h.scheduler.tick();
    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("fired");
    expect(stored?.runs).toBe(2);

    h.clock.value = timer.dueAt + 2 * TEN_MIN;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(2);
  });

  it("fires immediately when maxRuns is 1", async () => {
    const h = setup();
    const timer = await add(h.scheduler, {
      when: "10m",
      repeat: "10m",
      maxRuns: 1,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("fired");
    expect(stored?.runs).toBe(1);
  });

  it("keeps repeating without maxRuns", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "10m" });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    h.clock.value = timer.dueAt + TEN_MIN;
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.runs).toBe(2);
    expect(stored?.dueAt).toBe(timer.dueAt + 2 * TEN_MIN);
  });
});

describe("Scheduler retries", () => {
  it("backs off 30 seconds after the first failure", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.clock.value = timer.dueAt;
    h.setFire(async () => {
      throw new Error("boom");
    });
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.attempts).toBe(1);
    expect(stored?.runs).toBe(0);
    expect(stored?.dueAt).toBe(timer.dueAt + 30_000);
    expect(stored?.lastError).toBe("boom");
    expect(stored?.lastErrorAt).toBe(timer.dueAt);
  });

  it("backs off 2 minutes after the second failure", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.setFire(async () => {
      throw new Error("boom");
    });

    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    const first = await h.store.get(timer.id);
    if (first === undefined) {
      throw new Error("timer missing");
    }
    h.clock.value = first.dueAt;
    await h.scheduler.tick();

    const second = await h.store.get(timer.id);
    expect(second?.status).toBe("pending");
    expect(second?.attempts).toBe(2);
    expect(second?.dueAt).toBe(first.dueAt + 120_000);
  });

  it("marks a timer failed after the third failure", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.setFire(async () => {
      throw new Error("boom");
    });

    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    let stored = await h.store.get(timer.id);
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      if (stored === undefined) {
        throw new Error("timer missing");
      }
      h.clock.value = stored.dueAt;
      await h.scheduler.tick();
      stored = await h.store.get(timer.id);
    }

    expect(stored?.status).toBe("failed");
    expect(stored?.attempts).toBe(3);
    expect(stored?.runs).toBe(0);
  });

  it("reports a batch only once, when it is finally marked failed", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.setFire(async () => {
      throw new Error("boom");
    });

    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect(h.giveUps).toHaveLength(0);

    let stored = await h.store.get(timer.id);
    while (stored !== undefined && stored.status !== "failed") {
      h.clock.value = stored.dueAt;
      await h.scheduler.tick();
      stored = await h.store.get(timer.id);
    }
    expect(stored?.status).toBe("failed");
    expect(h.giveUps).toHaveLength(1);
    expect(h.giveUps[0]?.batch.timers.map((item) => item.id)).toEqual([timer.id]);
  });

  it("honours a custom maxAttempts of 1", async () => {
    const h = setup({ maxAttempts: 1 });
    const timer = await add(h.scheduler, { when: "10m" });
    h.clock.value = timer.dueAt;
    h.setFire(async () => {
      throw new Error("boom");
    });
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.attempts).toBe(1);
  });

  it("resets attempts after a successful retry", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    h.clock.value = timer.dueAt;
    h.setFire(async () => {
      throw new Error("boom");
    });
    await h.scheduler.tick();
    const failed = await h.store.get(timer.id);
    if (failed === undefined) {
      throw new Error("timer missing");
    }

    h.setFire(async () => undefined);
    h.clock.value = failed.dueAt;
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("fired");
    expect(stored?.attempts).toBe(0);
    expect(stored?.runs).toBe(1);
    expect(stored?.lastError).toBeUndefined();
    expect(stored?.lastErrorAt).toBeUndefined();
  });

  it("does not fire a failed repeating timer again", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "10m" });
    h.setFire(async () => {
      throw new Error("boom");
    });

    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    let stored = await h.store.get(timer.id);
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      if (stored === undefined) {
        throw new Error("timer missing");
      }
      h.clock.value = stored.dueAt;
      await h.scheduler.tick();
      stored = await h.store.get(timer.id);
    }
    expect(stored?.status).toBe("failed");

    const batchesBefore = h.batches.length;
    h.clock.value += 24 * 3_600_000;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(batchesBefore);
  });

  it("applies the same failure bookkeeping to every timer in a merged batch", async () => {
    const h = setup();
    const first = await seed(h.store, { dueAt: START - 100 });
    const second = await seed(h.store, { dueAt: START - 50 });
    h.setFire(async () => {
      throw new Error("boom");
    });
    await h.scheduler.tick();

    for (const timer of [first, second]) {
      const stored = await h.store.get(timer.id);
      expect(stored?.status).toBe("pending");
      expect(stored?.attempts).toBe(1);
      expect(stored?.dueAt).toBe(START + 30_000);
    }
  });
});

describe("Scheduler catch-up on start", () => {
  it("fires overdue timers one at a time as late batches", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const first = await seed(h.store, { botId: "b1", dueAt: START - 900_000 });
    const second = await seed(h.store, { botId: "b1", dueAt: START - 600_000 });
    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches).toHaveLength(2);
    expect(h.batches.every((batch) => batch.botId === "b1")).toBe(true);
    expect(h.batches.every((batch) => batch.late)).toBe(true);
    expect(h.batches.map((batch) => batch.timers[0]?.id)).toEqual([first.id, second.id]);

    expect((await h.store.get(first.id))?.status).toBe("fired");
    expect((await h.store.get(second.id))?.runs).toBe(1);
  });

  it("leaves timers inside the grace window to the next tick", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const timer = await seed(h.store, { dueAt: START - 60_000 });
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.batches).toHaveLength(0);

    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]?.late).toBe(false);
    expect((await h.store.get(timer.id))?.status).toBe("fired");
  });

  it("treats exactly the grace boundary as not late", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    await seed(h.store, { dueAt: START - 120_000 });
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.batches).toHaveLength(0);
  });

  it("creates one late batch per bot", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const b2 = await seed(h.store, { botId: "b2", dueAt: START - 900_000 });
    const b1 = await seed(h.store, { botId: "b1", dueAt: START - 900_000 });
    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches.map((batch) => batch.botId)).toEqual(["b1", "b2"]);
    expect(h.batches.every((batch) => batch.late)).toBe(true);
    expect(h.batches[0]?.timers[0]?.id).toBe(b1.id);
    expect(h.batches[1]?.timers[0]?.id).toBe(b2.id);
  });

  it("splits catch-up from recent overdue timers", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const old = await seed(h.store, { dueAt: START - 600_000 });
    const recent = await seed(h.store, { dueAt: START - 60_000 });
    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]?.timers.map((entry) => entry.id)).toEqual([old.id]);
    expect(h.batches[0]?.late).toBe(true);

    await h.scheduler.tick();
    expect(h.batches).toHaveLength(2);
    expect(h.batches[1]?.timers.map((entry) => entry.id)).toEqual([recent.id]);
    expect(h.batches[1]?.late).toBe(false);
  });

  it("respects idleOnly during catch-up", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const timer = await seed(h.store, { dueAt: START - 600_000 });
    h.blocked.add("b1");
    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches).toHaveLength(0);
    const untouched = await h.store.get(timer.id);
    expect(untouched?.status).toBe("pending");
    expect(untouched?.attempts).toBe(0);
    expect(untouched?.runs).toBe(0);

    h.blocked.delete("b1");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]?.late).toBe(false);
    expect((await h.store.get(timer.id))?.status).toBe("fired");
  });

  it("anchors a caught-up repeating timer to now", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const timer = await seed(h.store, {
      dueAt: START - 600_000,
      repeatMs: 600_000,
    });
    await h.scheduler.start();
    h.scheduler.stop();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.runs).toBe(1);
    expect(stored?.dueAt).toBe(START + 600_000);
  });

  it("applies retry bookkeeping to a failed catch-up batch", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    const first = await seed(h.store, { dueAt: START - 900_000 });
    const second = await seed(h.store, { dueAt: START - 800_000 });
    h.setFire(async () => {
      throw new Error("boom");
    });
    await h.scheduler.start();
    h.scheduler.stop();

    for (const timer of [first, second]) {
      const stored = await h.store.get(timer.id);
      expect(stored?.status).toBe("pending");
      expect(stored?.attempts).toBe(1);
      expect(stored?.dueAt).toBe(START + 30_000);
    }
  });

  it("does not replay a catch-up batch on the next tick", async () => {
    vi.useFakeTimers();
    const h = setup({ catchUpGraceMs: 120_000 });
    await seed(h.store, { dueAt: START - 600_000 });
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.batches).toHaveLength(1);

    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
  });
});

describe("Scheduler start and stop", () => {
  it("polls on the configured interval", async () => {
    vi.useFakeTimers();
    const h = setup({ pollMs: 5_000 });
    await h.scheduler.start();
    const timer = await add(h.scheduler, { when: "10s" });

    h.clock.value = START + 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.batches).toHaveLength(0);

    h.clock.value = START + 10_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.batches).toHaveLength(1);
    expect((await h.store.get(timer.id))?.status).toBe("fired");
    h.scheduler.stop();
  });

  it("stops polling after stop", async () => {
    vi.useFakeTimers();
    const h = setup({ pollMs: 5_000 });
    await h.scheduler.start();
    await add(h.scheduler, { when: "10s" });
    h.clock.value = START + 10_000;
    h.scheduler.stop();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.batches).toHaveLength(0);
  });
});

describe("Scheduler weekday repeats", () => {
  it("stores a weekday repeat as a one-day repeat", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, {
      when: "2027-01-18 09:00",
      days: "1-5",
    });

    expect(timer.days).toEqual([1, 2, 3, 4, 5]);
    expect(timer.repeatMs).toBe(DAY_MS);
    expect(timer.dueAt).toBe(localAt(2027, 1, 18));
    expect((await h.store.get(timer.id))?.days).toEqual([1, 2, 3, 4, 5]);
  });

  it("accepts an explicit 1d repeat together with days", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, {
      when: "2027-01-18 09:00",
      repeat: "1d",
      days: "1-5",
    });
    expect(timer.repeatMs).toBe(DAY_MS);
  });

  it("rejects days without a local wall-clock when", async () => {
    const h = setup();
    const relative = await h.scheduler.add({
      botId: "b1",
      when: "10m",
      note: "wake",
      days: "1-5",
    });
    expect(relative.ok).toBe(false);
    if (!relative.ok) {
      expect(relative.error).toContain("本地时间");
    }

    const iso = await h.scheduler.add({
      botId: "b1",
      when: "2027-01-18T09:00:00+08:00",
      note: "wake",
      days: "1-5",
    });
    expect(iso.ok).toBe(false);
  });

  it("rejects days combined with a non-daily interval", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const result = await h.scheduler.add({
      botId: "b1",
      when: "2027-01-18 09:00",
      note: "wake",
      repeat: "2h",
      days: "1-5",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("1d");
    }
  });

  it("rejects an at weekday outside the day set", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const result = await h.scheduler.add({
      botId: "b1",
      when: "2027-01-18 09:00",
      note: "wake",
      days: "6,7",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("星期");
    }
  });

  it("rejects malformed days", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const result = await h.scheduler.add({
      botId: "b1",
      when: "2027-01-18 09:00",
      note: "wake",
      days: "8",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("星期");
    }
  });

  it("reschedules to the next selected weekday", async () => {
    const h = setup();
    const timer = await seed(h.store, {
      dueAt: localAt(2027, 1, 18),
      repeatMs: DAY_MS,
      days: [1],
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.runs).toBe(1);
    expect(stored?.dueAt).toBe(localAt(2027, 1, 25));
  });

  it("skips missed weekdays when a run is late", async () => {
    const h = setup();
    const timer = await seed(h.store, {
      dueAt: localAt(2027, 1, 15),
      repeatMs: DAY_MS,
      days: [5],
    });
    h.clock.value = localAt(2027, 1, 20, 10, 0);
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.runs).toBe(1);
    expect(stored?.dueAt).toBe(localAt(2027, 1, 22));
  });

  it("stops a weekday repeat at maxRuns", async () => {
    const h = setup();
    const timer = await seed(h.store, {
      dueAt: localAt(2027, 1, 18),
      repeatMs: DAY_MS,
      days: [1],
      maxRuns: 1,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();

    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("fired");
    expect(stored?.runs).toBe(1);
  });
});

describe("Scheduler pause", () => {
  it("stores a timer that starts paused", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", paused: true });
    expect(timer.paused).toBe(true);
    expect((await h.store.get(timer.id))?.paused).toBe(true);
  });

  it("does not fire a paused timer", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", paused: true });
    h.clock.value = timer.dueAt + TEN_MIN;
    await h.scheduler.tick();

    expect(h.batches).toHaveLength(0);
    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.runs).toBe(0);
    expect(stored?.dueAt).toBe(timer.dueAt);
  });

  it("fires normally after a paused timer is resumed", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", paused: true });
    const resumed = await h.scheduler.update(timer.id, { paused: false });
    expect(resumed.ok).toBe(true);

    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    const stored = await h.store.get(timer.id);
    expect(stored?.status).toBe("fired");
    expect(stored?.paused).toBeUndefined();
  });

  it("keeps a pending timer while it is paused and lists it", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    await h.scheduler.update(timer.id, { paused: true });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();

    expect(h.batches).toHaveLength(0);
    const listed = await h.scheduler.list("b1");
    expect(listed.map((entry) => entry.id)).toEqual([timer.id]);
    expect(listed[0]?.paused).toBe(true);
  });

  it("pauses only that timer, not the rest of the bot's batch", async () => {
    const h = setup();
    const paused = await seed(h.store, { dueAt: START - 100, paused: true });
    const active = await seed(h.store, { dueAt: START - 200 });
    await h.scheduler.tick();

    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]?.timers.map((entry) => entry.id)).toEqual([active.id]);
    expect((await h.store.get(paused.id))?.status).toBe("pending");
  });
});

describe("Scheduler.update", () => {
  it("changes the note and keeps the due time", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", note: "old" });
    const result = await h.scheduler.update(timer.id, { note: " new " });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.timer.note).toBe("new");
      expect(result.timer.dueAt).toBe(timer.dueAt);
    }
    expect((await h.store.get(timer.id))?.note).toBe("new");
  });

  it("rejects an empty note", async () => {
    const h = setup();
    const timer = await add(h.scheduler);
    const result = await h.scheduler.update(timer.id, { note: "   " });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("note");
    }
  });

  it("moves a timer with a new relative when", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    const result = await h.scheduler.update(timer.id, { when: "20m" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.timer.dueAt).toBe(START + 20 * 60_000);
    }
  });

  it("rejects an unparseable when", async () => {
    const h = setup();
    const timer = await add(h.scheduler);
    const result = await h.scheduler.update(timer.id, { when: "soon" });
    expect(result.ok).toBe(false);
  });

  it("clears the repeat interval", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "10m" });
    const result = await h.scheduler.update(timer.id, { repeat: null });
    expect(result.ok).toBe(true);
    expect((await h.store.get(timer.id))?.repeatMs).toBeUndefined();
  });

  it("replaces the repeat interval", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "10m" });
    const result = await h.scheduler.update(timer.id, { repeat: "1h" });
    expect(result.ok).toBe(true);
    expect((await h.store.get(timer.id))?.repeatMs).toBe(3_600_000);
  });

  it("switches a one-shot to weekdays and fixes the weekday", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, { when: "2027-01-18 09:00" });
    const result = await h.scheduler.update(timer.id, { days: "6,7" });

    expect(result.ok).toBe(true);
    const stored = await h.store.get(timer.id);
    expect(stored?.days).toEqual([6, 7]);
    expect(stored?.repeatMs).toBe(DAY_MS);
    expect(stored?.dueAt).toBe(localAt(2027, 1, 23));
  });

  it("picks a nearer weekday than the old due date", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, { when: "2027-01-25 09:00" });
    const result = await h.scheduler.update(timer.id, { days: "3" });
    expect(result.ok).toBe(true);
    expect((await h.store.get(timer.id))?.dueAt).toBe(localAt(2027, 1, 20));
  });

  it("keeps the due time when the weekday already matches", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, { when: "2027-01-18 09:00" });
    const result = await h.scheduler.update(timer.id, { days: "1-5" });
    expect(result.ok).toBe(true);
    expect((await h.store.get(timer.id))?.dueAt).toBe(localAt(2027, 1, 18));
  });

  it("clears days when the repeat is cleared", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, { when: "2027-01-18 09:00", days: "1-5" });
    const result = await h.scheduler.update(timer.id, { repeat: null });

    expect(result.ok).toBe(true);
    const stored = await h.store.get(timer.id);
    expect(stored?.days).toBeUndefined();
    expect(stored?.repeatMs).toBeUndefined();
  });

  it("rejects days while an interval repeat is still set", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "10m" });
    const result = await h.scheduler.update(timer.id, { days: "1-5" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("1d");
    }
  });

  it("rejects a relative when on a weekday repeat", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, { when: "2027-01-18 09:00", days: "1-5" });
    const result = await h.scheduler.update(timer.id, { when: "10m" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("本地时间");
    }
  });

  it("clears days with days: null", async () => {
    const h = setup();
    h.clock.value = localAt(2027, 1, 18, 8, 0);
    const timer = await add(h.scheduler, { when: "2027-01-18 09:00", days: "1-5" });
    const result = await h.scheduler.update(timer.id, { days: null });

    expect(result.ok).toBe(true);
    expect((await h.store.get(timer.id))?.days).toBeUndefined();
  });

  it("sets and clears the end condition", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "1h" });
    const set = await h.scheduler.update(timer.id, { maxRuns: 3 });
    expect(set.ok).toBe(true);
    expect((await h.store.get(timer.id))?.maxRuns).toBe(3);
    const cleared = await h.scheduler.update(timer.id, { maxRuns: null });
    expect(cleared.ok).toBe(true);
    expect((await h.store.get(timer.id))?.maxRuns).toBeUndefined();
  });

  it("rejects an end condition without a repeat", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m" });
    const result = await h.scheduler.update(timer.id, { maxRuns: 2 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("repeat");
    }
  });

  it("rejects a fractional end condition", async () => {
    const h = setup();
    const timer = await add(h.scheduler, { when: "10m", repeat: "1h" });
    const result = await h.scheduler.update(timer.id, { maxRuns: 1.5 });
    expect(result.ok).toBe(false);
  });

  it("resets attempts after a change", async () => {
    const h = setup();
    const timer = await seed(h.store, { dueAt: START, attempts: 2 });
    const result = await h.scheduler.update(timer.id, { note: "retry" });
    expect(result.ok).toBe(true);
    expect((await h.store.get(timer.id))?.attempts).toBe(0);
  });

  it("reports an unknown id as not found", async () => {
    const h = setup();
    const result = await h.scheduler.update("missing", { note: "x" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.notFound).toBe(true);
    }
  });

  it("refuses to update a timer that already fired", async () => {
    const h = setup();
    const timer = await seed(h.store, { status: "fired" });
    const result = await h.scheduler.update(timer.id, { note: "x" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.notFound).toBe(true);
    }
    expect((await h.store.get(timer.id))?.note).toBe("note");
  });
});
