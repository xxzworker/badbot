/**
 * qf-timers: the leftovers from the qa-timers report.
 *
 * 1. 每天 is a calendar day (seven-day set), not a fixed 24 hours, and old rows
 *    written as a 24-hour repeat are migrated at load.
 * 2. A routine that used up maxRuns can be extended.
 * 3. Two timers due in the same millisecond fire in creation order.
 * 4. FireBatch has no dead fields.
 * 5. quiet-hours has one entry point (canFire), not a second unused one.
 *
 * Like qa-timers, everything drives a fake clock through the scheduler's `now`
 * hook and sets `process.env.TZ` explicitly where the wall clock matters.
 */

import { afterEach, describe, expect, it } from "vitest";
import { isInQuietHours } from "../quiet-hours.js";
import { createWakeupTools, type WakeupToolDeps } from "../tools/wakeups.js";
import { DAY_MS } from "./days.js";
import { MemoryTimerStore } from "./memory-store.js";
import { Scheduler } from "./scheduler.js";
import type { AddTimerInput, FireBatch, SchedulerOptions } from "./scheduler.js";
import type { Timer } from "./types.js";

const NEW_YORK = "America/New_York";
const SHANGHAI = "Asia/Shanghai";
const ORIGINAL_TZ = process.env["TZ"];

function useTimezone(tz: string | undefined): void {
  if (tz === undefined) {
    delete process.env["TZ"];
  } else {
    process.env["TZ"] = tz;
  }
}

afterEach(() => {
  useTimezone(ORIGINAL_TZ);
});

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

interface Harness {
  store: MemoryTimerStore;
  clock: { value: number };
  batches: FireBatch[];
  scheduler: Scheduler;
}

function makeHarness(start: number, canFire: (botId: string) => boolean = () => true): Harness {
  const store = new MemoryTimerStore();
  const clock = { value: start };
  const batches: FireBatch[] = [];
  const options: SchedulerOptions = {
    store,
    now: () => clock.value,
    canFire,
    onFire: async (batch) => {
      batches.push(batch);
    },
  };
  return { store, clock, batches, scheduler: new Scheduler(options) };
}

async function addOk(scheduler: Scheduler, input: AddTimerInput): Promise<Timer> {
  const result = await scheduler.add(input);
  if (!result.ok) throw new Error(`add should succeed: ${result.error}`);
  return result.timer;
}

async function load(scheduler: Scheduler, id: string): Promise<Timer> {
  const timer = await scheduler.get(id);
  if (timer === undefined) throw new Error(`timer vanished: ${id}`);
  return timer;
}

function stored(id: string, dueAt: number, extra: Partial<Timer> = {}): Timer {
  return {
    id,
    botId: "main",
    dueAt,
    note: "检查",
    createdAt: dueAt - 1_000,
    status: "pending",
    attempts: 0,
    runs: 0,
    ...extra,
  };
}

// 2026-10-29 01:00 UTC
const START = Date.UTC(2026, 9, 29, 1, 0, 0);

describe("qf-timers: 每天 is a calendar day", () => {
  it("stores a 1d repeat that starts at a clock time as the seven-day set", async () => {
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-02 09:00",
      note: "早报",
      repeat: "1d",
    });
    expect(timer.days).toEqual(EVERY_DAY);
    expect(timer.repeatMs).toBe(DAY_MS);
    expect(timer.dueAt).toBe(Date.parse("2026-06-02T09:00:00+08:00"));
  });

  it("keeps a 1d repeat from a relative start as a 24-hour interval", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1d",
      note: "一天后开始",
      repeat: "1d",
    });
    expect(timer.days).toBeUndefined();
    expect(timer.repeatMs).toBe(DAY_MS);
  });

  it("leaves a 2d repeat a fixed interval", async () => {
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-02 09:00",
      note: "隔天",
      repeat: "2d",
    });
    expect(timer.days).toBeUndefined();
    expect(timer.repeatMs).toBe(2 * DAY_MS);
  });

  it("migrates an existing 24-hour daily row to the seven-day set on start", async () => {
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const dueAt = Date.parse("2026-06-02T09:00:00+08:00");
    await h.store.insert(stored("legacy", dueAt, { repeatMs: DAY_MS, note: "每天九点" }));

    await h.scheduler.start();
    h.scheduler.stop();

    const migrated = await h.store.get("legacy");
    expect(migrated?.days).toEqual(EVERY_DAY);
    expect(migrated?.repeatMs).toBe(DAY_MS);
    // The next run stays the instant it already had.
    expect(migrated?.dueAt).toBe(dueAt);
  });

  it("does not touch a legacy row that already has a day set", async () => {
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const dueAt = Date.parse("2026-06-02T09:00:00+08:00");
    await h.store.insert(stored("workdays", dueAt, { repeatMs: DAY_MS, days: [1, 2, 3, 4, 5] }));

    await h.scheduler.start();
    h.scheduler.stop();

    expect((await h.store.get("workdays"))?.days).toEqual([1, 2, 3, 4, 5]);
  });

  it("keeps the day set when the settings page saves a daily routine", async () => {
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    // What the settings page sends for 每天: a null interval plus the day set.
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-02 09:00",
      note: "早报",
    });
    const updated = await h.scheduler.update(timer.id, { repeat: null, days: "1-7" });
    expect(updated.ok).toBe(true);

    const after = await load(h.scheduler, timer.id);
    expect(after.days).toEqual(EVERY_DAY);
    expect(after.repeatMs).toBe(DAY_MS);
  });

  it("turns an explicit every 1d update into a calendar day", async () => {
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-02 09:00",
      note: "早报",
      repeat: "2h",
    });
    const updated = await h.scheduler.update(timer.id, { repeat: "1d" });
    expect(updated.ok).toBe(true);

    const after = await load(h.scheduler, timer.id);
    expect(after.days).toEqual(EVERY_DAY);
    expect(after.repeatMs).toBe(DAY_MS);
  });

  it("gives the model's update_routine 每天 a calendar day as well", async () => {
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const deps: WakeupToolDeps = {
      botId: "main",
      add: (input) => h.scheduler.add(input),
      cancel: (id) => h.scheduler.cancel(id),
      list: (botId) => h.scheduler.list(botId),
      get: (id) => h.scheduler.get(id),
      update: (id, input) => h.scheduler.update(id, input),
      onChange: () => undefined,
    };
    const tool = createWakeupTools(deps)[0];
    if (tool === undefined) throw new Error("missing update_routine tool");
    await tool.execute(
      "c1",
      { action: "create", at: "2026-06-02 09:00", every: "1d", prompt: "每天早报" },
      undefined,
      undefined,
      {} as never,
    );

    const [timer] = await h.scheduler.list("main");
    expect(timer?.days).toEqual(EVERY_DAY);
    expect(timer?.repeatMs).toBe(DAY_MS);
  });

  it("runs a 09:00 daily routine at 09:00 across the spring-forward day", async () => {
    useTimezone(NEW_YORK);
    const h = makeHarness(Date.parse("2026-03-06T12:00:00Z"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-03-07 09:00",
      note: "早报",
      repeat: "1d",
    });
    const slots: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const current = await load(h.scheduler, timer.id);
      slots.push(current.dueAt);
      h.clock.value = current.dueAt;
      await h.scheduler.tick();
    }
    expect(slots.map((slot) => new Date(slot).getHours())).toEqual([9, 9, 9]);
    // 2026-03-07 09:00 EST, then 09:00 EDT on the day the clocks moved.
    expect(slots[0]).toBe(Date.parse("2026-03-07T14:00:00Z"));
    expect(slots[1]).toBe(Date.parse("2026-03-08T13:00:00Z"));
  });
});

describe("qf-timers: a finished maxRuns routine can be changed", () => {
  async function finished(
    h: Harness,
    maxRuns: number,
  ): Promise<Timer> {
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "跑几次就停",
      repeat: "1d",
      maxRuns,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    const after = await load(h.scheduler, timer.id);
    expect(after.status).toBe("fired");
    return after;
  }

  it("runs again after the owner raises maxRuns", async () => {
    const h = makeHarness(START);
    const timer = await finished(h, 1);

    const extended = await h.scheduler.update(timer.id, { maxRuns: 2 });
    expect(extended.ok).toBe(true);
    const revived = await load(h.scheduler, timer.id);
    expect(revived.status).toBe("pending");
    // The run count is history, not a counter to reset: two runs means one more.
    expect(revived.runs).toBe(1);

    h.clock.value = revived.dueAt;
    await h.scheduler.tick();
    const done = await load(h.scheduler, timer.id);
    expect(done.runs).toBe(2);
    expect(done.status).toBe("fired");
  });

  it("runs again after the owner moves it to another time", async () => {
    const h = makeHarness(START);
    const timer = await finished(h, 1);

    const moved = await h.scheduler.update(timer.id, { when: "3d" });
    expect(moved.ok).toBe(true);
    const revived = await load(h.scheduler, timer.id);
    expect(revived.status).toBe("pending");
    expect(revived.dueAt).toBe(h.clock.value + 3 * DAY_MS);
  });

  it("stays finished when only the prompt changes", async () => {
    const h = makeHarness(START);
    const timer = await finished(h, 1);

    const edited = await h.scheduler.update(timer.id, { note: "新提示词" });
    expect(edited.ok).toBe(true);
    const after = await load(h.scheduler, timer.id);
    expect(after.status).toBe("fired");
    expect(after.note).toBe("新提示词");
  });

  it("still refuses a cancelled routine and a finished one-shot", async () => {
    const h = makeHarness(START);
    const cancelled = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "取消的",
      repeat: "1d",
      maxRuns: 2,
    });
    expect(await h.scheduler.cancel(cancelled.id)).toBe(true);
    const onCancel = await h.scheduler.update(cancelled.id, { maxRuns: 5 });
    expect(onCancel.ok).toBe(false);
    if (!onCancel.ok) expect(onCancel.notFound).toBe(true);

    const oneShot = await addOk(h.scheduler, { botId: "main", when: "1m", note: "一次" });
    h.clock.value = oneShot.dueAt;
    await h.scheduler.tick();
    expect((await load(h.scheduler, oneShot.id)).status).toBe("fired");
    const onOneShot = await h.scheduler.update(oneShot.id, { when: "3d" });
    expect(onOneShot.ok).toBe(false);
  });
});

describe("qf-timers: two timers at the same instant", () => {
  it("fires timers created in the same millisecond in creation order", async () => {
    const h = makeHarness(START);
    const notes = ["第一条", "第二条", "第三条"];
    const created: Timer[] = [];
    for (const note of notes) {
      created.push(await addOk(h.scheduler, { botId: "main", when: "1m", note }));
    }
    // Same due time, distinct creation stamps: the stores order by createdAt.
    expect(new Set(created.map((timer) => timer.dueAt)).size).toBe(1);
    const stamps = created.map((timer) => timer.createdAt);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    expect(new Set(stamps).size).toBe(3);

    h.clock.value = created[0]?.dueAt ?? START;
    await h.scheduler.tick();
    expect(h.batches.map((batch) => batch.timers[0]?.note)).toEqual(notes);
  });

  it("keeps creation order when the first routine deletes the next one in the tick", async () => {
    // The visible consequence of the old id tie-break: the run of a same-instant
    // routine could fire before, and cancel, the one created first.
    const h = makeHarness(START);
    const first = await addOk(h.scheduler, { botId: "main", when: "1m", note: "第一条" });
    const second = await addOk(h.scheduler, { botId: "main", when: "1m", note: "第二条" });
    const delivered: string[] = [];
    const scheduler = new Scheduler({
      store: h.store,
      now: () => h.clock.value,
      canFire: () => true,
      onFire: async (batch) => {
        const timer = batch.timers[0];
        if (timer === undefined) return;
        delivered.push(timer.note);
        await scheduler.cancel(second.id);
      },
    });
    h.clock.value = first.dueAt;
    await scheduler.tick();
    expect(delivered).toEqual(["第一条"]);
    expect((await load(scheduler, first.id)).status).toBe("fired");
    expect((await load(scheduler, second.id)).status).toBe("cancelled");
  });
});

describe("qf-timers: a late catch-up batch is one timer", () => {
  it("delivers each overdue routine once, flagged late, and never coalesces them", async () => {
    // FireBatch used to carry a mergedCount that was always 1 and a comment saying
    // catch-up merged a bot's overdue timers into one batch. It never did: the
    // batch is one timer, and the formatter joins notes only because the array is
    // a list. This pins what the code actually does.
    const h = makeHarness(Date.now());
    const now = h.clock.value;
    await h.store.insert(stored("first", now - 3 * 60 * 60_000, { createdAt: now - 3_000 }));
    await h.store.insert(stored("second", now - 2 * 60 * 60_000, { createdAt: now - 2_000 }));

    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches).toHaveLength(2);
    expect(h.batches.every((batch) => batch.timers.length === 1)).toBe(true);
    expect(h.batches.every((batch) => batch.late)).toBe(true);
    expect(h.batches.map((batch) => batch.timers[0]?.id)).toEqual(["first", "second"]);
  });
});

describe("qf-timers: quiet hours have one entry point", () => {
  const NIGHT = { start: "23:00", end: "07:00" };

  it("is applied through canFire, which leaves the timer pending instead of moving it", async () => {
    // Deferring used to have two implementations: the scheduler asks canFire (built
    // from isInQuietHours in packages/server/src/runtime/routines.ts) and nothing
    // else. A due timer inside the window keeps its dueAt and fires when the owner
    // is awake again, so the unused deferIfQuiet/quietHoursEndAt pair is gone.
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-06-01T20:00:00+08:00"), (botId) => {
      return botId !== "main" || !isInQuietHours(NIGHT, new Date(h.clock.value));
    });
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-01 23:00",
      note: "夜间巡检",
      repeat: "1d",
    });

    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
    const held = await load(h.scheduler, timer.id);
    expect(held.status).toBe("pending");
    expect(held.dueAt).toBe(timer.dueAt);

    h.clock.value = Date.parse("2026-06-02T07:00:00+08:00");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    expect((await load(h.scheduler, timer.id)).runs).toBe(1);
  });
});
