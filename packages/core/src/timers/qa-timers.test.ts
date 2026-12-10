/**
 * qa-timers: clock-sensitive checks for timers, routines and quiet hours.
 *
 * Every test drives a fake clock through the scheduler's `now` hook and sets
 * `process.env.TZ` explicitly, so nothing waits and nothing depends on the
 * machine zone. The process zone is how the server applies the owner's
 * timezone setting (`applyStoredTimezone` assigns `TZ` at boot and on save),
 * so setting `TZ` here is the same lever the product uses.
 */

import { afterEach, describe, expect, it } from "vitest";
import { isInQuietHours } from "../quiet-hours.js";
import { DAY_MS } from "./days.js";
import type { FireBatch, AddTimerInput, SchedulerOptions } from "./scheduler.js";
import { MemoryTimerStore } from "./memory-store.js";
import { Scheduler } from "./scheduler.js";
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

interface Harness {
  store: MemoryTimerStore;
  clock: { value: number };
  batches: FireBatch[];
  scheduler: Scheduler;
}

function makeHarness(
  start: number,
  overrides: {
    canFire?: (botId: string) => boolean;
    onFire?: (batch: FireBatch) => Promise<void>;
    catchUpGraceMs?: number;
    maxAttempts?: number;
  } = {},
): Harness {
  const store = new MemoryTimerStore();
  const clock = { value: start };
  const batches: FireBatch[] = [];
  const options: SchedulerOptions = {
    store,
    now: () => clock.value,
    canFire: overrides.canFire ?? (() => true),
    onFire:
      overrides.onFire ??
      (async (batch) => {
        batches.push(batch);
      }),
  };
  if (overrides.catchUpGraceMs !== undefined) options.catchUpGraceMs = overrides.catchUpGraceMs;
  if (overrides.maxAttempts !== undefined) options.maxAttempts = overrides.maxAttempts;
  return { store, clock, batches, scheduler: new Scheduler(options) };
}

function baseTimer(id: string, dueAt: number, extra: Partial<Timer> = {}): Timer {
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

async function addOk(scheduler: Scheduler, input: AddTimerInput): Promise<Timer> {
  const result = await scheduler.add(input);
  if (!result.ok) throw new Error(`add should succeed: ${result.error}`);
  return result.timer;
}

async function addError(scheduler: Scheduler, input: AddTimerInput): Promise<string> {
  const result = await scheduler.add(input);
  if (result.ok) throw new Error("add should fail");
  return result.error;
}

async function load(scheduler: Scheduler, id: string): Promise<Timer> {
  const timer = await scheduler.get(id);
  if (timer === undefined) throw new Error(`timer vanished: ${id}`);
  return timer;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    promise,
    resolve: () => {
      resolve?.();
    },
  };
}

// 2026-10-29 01:00 UTC.
const START = Date.UTC(2026, 9, 29, 1, 0, 0);

describe("qa-timers: timezone handling", () => {
  it("resolves a local wall clock in the process timezone, which follows the owner setting", async () => {
    useTimezone(SHANGHAI);
    const shanghaiNow = Date.parse("2026-06-01T00:00:00+08:00");
    const shanghai = makeHarness(shanghaiNow);
    const shanghaiTimer = await addOk(shanghai.scheduler, {
      botId: "main",
      when: "2026-06-01 09:00",
      note: "早报",
    });
    expect(shanghaiTimer.dueAt).toBe(Date.parse("2026-06-01T09:00:00+08:00"));

    // The same text means a different instant once the owner's zone changes.
    useTimezone(NEW_YORK);
    const newYork = makeHarness(Date.parse("2026-05-31T12:00:00-04:00"));
    const newYorkTimer = await addOk(newYork.scheduler, {
      botId: "main",
      when: "2026-06-01 09:00",
      note: "早报",
    });
    expect(newYorkTimer.dueAt).toBe(Date.parse("2026-06-01T09:00:00-04:00"));
  });

  it("keeps a daily 09:00 routine once a day across the spring-forward day", async () => {
    useTimezone(NEW_YORK);
    // Fri 2026-03-06 12:00 EST; DST starts Sun 2026-03-08.
    const h = makeHarness(Date.parse("2026-03-06T17:00:00Z"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-03-07 09:00",
      note: "站会",
      days: "1-7",
    });
    expect(timer.dueAt).toBe(Date.parse("2026-03-07T14:00:00Z"));

    const slots = [
      Date.parse("2026-03-07T14:00:00Z"),
      Date.parse("2026-03-08T13:00:00Z"),
      Date.parse("2026-03-09T13:00:00Z"),
    ];
    // The DST day is 23 hours long, the following one 24: one run at 09:00 each.
    expect((slots[1] ?? 0) - (slots[0] ?? 0)).toBe(23 * 3_600_000);
    expect((slots[2] ?? 0) - (slots[1] ?? 0)).toBe(24 * 3_600_000);

    for (const [index, slot] of slots.entries()) {
      h.clock.value = slot;
      await h.scheduler.tick();
      expect(h.batches).toHaveLength(index + 1);
      expect(h.batches[index]?.timers[0]?.dueAt).toBe(slot);
      const after = await load(h.scheduler, timer.id);
      expect(after.lastFiredAt).toBe(slot);
      expect(new Date(slot).getHours()).toBe(9);
      // Nothing fires twice inside the same day.
      await h.scheduler.tick();
      expect(h.batches).toHaveLength(index + 1);
    }
    expect((await load(h.scheduler, timer.id)).runs).toBe(3);
  });

  it("keeps a daily 09:00 routine once a day across the fall-back day", async () => {
    useTimezone(NEW_YORK);
    // Fri 2026-10-30 12:00 EDT; DST ends Sun 2026-11-01.
    const h = makeHarness(Date.parse("2026-10-30T16:00:00Z"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-10-31 09:00",
      note: "站会",
      days: "1-7",
    });
    expect(timer.dueAt).toBe(Date.parse("2026-10-31T13:00:00Z"));

    const slots = [
      Date.parse("2026-10-31T13:00:00Z"),
      Date.parse("2026-11-01T14:00:00Z"),
      Date.parse("2026-11-02T14:00:00Z"),
    ];
    // The fall-back day is 25 hours long.
    expect((slots[1] ?? 0) - (slots[0] ?? 0)).toBe(25 * 3_600_000);

    for (const [index, slot] of slots.entries()) {
      h.clock.value = slot;
      await h.scheduler.tick();
      expect(h.batches).toHaveLength(index + 1);
      expect(new Date(slot).getHours()).toBe(9);
    }
    const after = await load(h.scheduler, timer.id);
    expect(after.runs).toBe(3);
    expect(after.dueAt).toBe(Date.parse("2026-11-03T14:00:00Z"));
  });

  it("rejects a local time the spring-forward day skips", async () => {
    useTimezone(NEW_YORK);
    const h = makeHarness(Date.parse("2026-03-07T17:00:00Z"));
    const error = await addError(h.scheduler, {
      botId: "main",
      when: "2026-03-08 02:30",
      note: "夜里两点半",
    });
    expect(error).toContain("不存在");
    expect(await h.store.listAllPending()).toHaveLength(0);
  });

  it("picks one instant for the repeated 01:30 on the fall-back day", async () => {
    useTimezone(NEW_YORK);
    const h = makeHarness(Date.parse("2026-10-31T17:00:00Z"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-11-01 01:30",
      note: "夜里一点半",
    });
    // The first of the two 01:30 instants (EDT), never both.
    expect(timer.dueAt).toBe(Date.parse("2026-11-01T05:30:00Z"));
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
  });

  it("keeps a daily repeat at the same wall-clock time across DST", async () => {
    // "每天 9 点" is a calendar day, not a fixed 24 hours, so the routine still
    // runs at 09:00 local after spring-forward instead of drifting to 10:00.
    useTimezone(NEW_YORK);
    const h = makeHarness(Date.parse("2026-03-06T17:00:00Z"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-03-07 09:00",
      note: "每天九点",
      repeat: "1d",
    });
    expect(timer.days).toEqual([1, 2, 3, 4, 5, 6, 7]);
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    const after = await load(h.scheduler, timer.id);
    expect(after.dueAt).toBe(Date.parse("2026-03-08T13:00:00Z"));
    expect(new Date(after.dueAt).getHours()).toBe(9);
  });

  it("does not shift a daily repeat by the lateness of one run", async () => {
    // A 09:00 daily routine that runs 10 minutes late (busy bot, quiet hours) is
    // back at 09:00 the next day: the wall clock is the anchor, not the last run.
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-06-01T00:00:00+08:00"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-02 09:00",
      note: "每天九点",
      repeat: "1d",
    });
    h.clock.value = timer.dueAt + 10 * 60_000;
    await h.scheduler.tick();
    const after = await load(h.scheduler, timer.id);
    expect(after.dueAt).toBe(timer.dueAt + DAY_MS);
    expect(new Date(after.dueAt).getMinutes()).toBe(0);
  });

  it("keeps the stored instant when the owner changes timezone, so the local clock shifts", async () => {
    // Documented current behaviour: timers store an instant, not a zone, so a
    // 09:00 Shanghai routine becomes 21:00 New York after the zone change.
    useTimezone(SHANGHAI);
    const h = makeHarness(Date.parse("2026-05-31T12:00:00+08:00"));
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-01 09:00",
      note: "早报",
      days: "1-7",
    });
    expect(timer.dueAt).toBe(Date.parse("2026-06-01T01:00:00Z"));

    useTimezone(NEW_YORK);
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    const after = await load(h.scheduler, timer.id);
    expect(after.status).toBe("pending");
    // 21:00 in New York, which keeps the original 09:00 Shanghai instant.
    expect(new Date(after.dueAt).getHours()).toBe(21);
    expect(after.dueAt).toBe(Date.parse("2026-06-02T01:00:00Z"));
  });
});

describe("qa-timers: missed runs after a downtime", () => {
  it("fires a one-shot missed by three hours exactly once, as a late batch", async () => {
    const h = makeHarness(START);
    await h.store.insert(baseTimer("missed", START - 3 * 3_600_000));
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]?.late).toBe(true);
    const after = await load(h.scheduler, "missed");
    expect(after.status).toBe("fired");
    expect(after.runs).toBe(1);
    expect(after.attempts).toBe(0);
  });

  it("fires a daily routine missed by three hours once and returns to tomorrow 09:00", async () => {
    useTimezone(SHANGHAI);
    const dueAt = Date.parse("2026-06-01T09:00:00+08:00");
    const h = makeHarness(dueAt - 60_000);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-01 09:00",
      note: "早报",
      days: "1-7",
    });
    // The process was down from 09:00 until 12:00.
    h.clock.value = dueAt + 3 * 3_600_000;
    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]?.late).toBe(true);
    const after = await load(h.scheduler, timer.id);
    expect(after.runs).toBe(1);
    expect(after.status).toBe("pending");
    // Missed slots are skipped, not replayed: the next run is tomorrow 09:00.
    expect(after.dueAt).toBe(Date.parse("2026-06-02T09:00:00+08:00"));
    expect(new Date(after.dueAt).getHours()).toBe(9);
  });

  it("fires an hourly routine missed three times once and anchors the next run to now", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1h",
      note: "看队列",
      repeat: "1h",
    });
    h.clock.value = START + 3 * 3_600_000 + 60_000;
    await h.scheduler.start();
    h.scheduler.stop();

    expect(h.batches).toHaveLength(1);
    const after = await load(h.scheduler, timer.id);
    expect(after.runs).toBe(1);
    expect(after.dueAt).toBe(h.clock.value + 3_600_000);
  });

  it("leaves a catch-up batch for when a busy bot is free", async () => {
    let idle = false;
    const h = makeHarness(START, { canFire: () => idle });
    await h.store.insert(baseTimer("missed", START - 3 * 3_600_000));
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.batches).toHaveLength(0);
    expect((await load(h.scheduler, "missed")).status).toBe("pending");

    idle = true;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    // The catch-up flag is gone by the time the regular poll picks it up, but
    // the batch is still delivered once.
    expect(h.batches[0]?.late).toBe(false);
    const after = await load(h.scheduler, "missed");
    expect(after.status).toBe("fired");
  });

  it("does not replay a caught-up timer on a second restart", async () => {
    const h = makeHarness(START);
    await h.store.insert(baseTimer("missed", START - 3 * 3_600_000));
    await h.scheduler.start();
    h.scheduler.stop();
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.batches).toHaveLength(1);
    expect((await load(h.scheduler, "missed")).runs).toBe(1);
  });
});

describe("qa-timers: maxRuns", () => {
  it("stops a repeat at maxRuns and keeps the count on a restart", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "三天后停",
      repeat: "1d",
      maxRuns: 3,
    });
    for (let run = 1; run <= 3; run += 1) {
      h.clock.value = timer.dueAt + (run - 1) * DAY_MS;
      await h.scheduler.tick();
      expect(h.batches).toHaveLength(run);
    }
    const stopped = await load(h.scheduler, timer.id);
    expect(stopped.runs).toBe(3);
    expect(stopped.status).toBe("fired");

    // A fresh scheduler over the same store (a server restart) must not revive it.
    const restarted = new Scheduler({
      store: h.store,
      now: () => h.clock.value,
      canFire: () => true,
      onFire: async (batch) => {
        h.batches.push(batch);
      },
    });
    h.clock.value = stopped.dueAt + DAY_MS;
    await restarted.tick();
    expect(h.batches).toHaveLength(3);
    expect(await restarted.cancel(timer.id)).toBe(false);
  });

  it("keeps the run count when the routine note is edited", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "旧提示词",
      repeat: "1d",
      maxRuns: 2,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    const edited = await h.scheduler.update(timer.id, { note: "新提示词" });
    expect(edited.ok).toBe(true);
    const afterEdit = await load(h.scheduler, timer.id);
    expect(afterEdit.runs).toBe(1);

    h.clock.value = afterEdit.dueAt;
    await h.scheduler.tick();
    const stopped = await load(h.scheduler, timer.id);
    expect(stopped.runs).toBe(2);
    expect(stopped.status).toBe("fired");
    expect(h.batches).toHaveLength(2);
  });

  it("keeps the run count across a pause and resume", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "两次",
      repeat: "1d",
      maxRuns: 2,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect((await h.scheduler.update(timer.id, { paused: true })).ok).toBe(true);

    const paused = await load(h.scheduler, timer.id);
    h.clock.value = paused.dueAt;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);

    expect((await h.scheduler.update(timer.id, { paused: false })).ok).toBe(true);
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(2);
    const stopped = await load(h.scheduler, timer.id);
    expect(stopped.runs).toBe(2);
    expect(stopped.status).toBe("fired");
  });

  it("extends a routine that already used up maxRuns", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "只跑一次",
      repeat: "1d",
      maxRuns: 1,
    });
    h.clock.value = timer.dueAt;
    await h.scheduler.tick();
    expect((await load(h.scheduler, timer.id)).status).toBe("fired");
    // A finished routine can be given more runs instead of being deleted and rebuilt.
    const extended = await h.scheduler.update(timer.id, { maxRuns: 5 });
    expect(extended.ok).toBe(true);
    const after = await load(h.scheduler, timer.id);
    expect(after.status).toBe("pending");
    expect(after.runs).toBe(1);
  });
});

describe("qa-timers: quiet hours across midnight", () => {
  const NIGHT = { start: "23:00", end: "07:00" };

  it("treats 23:00-07:00 as inside from 23:00 until 07:00", () => {
    const inside = (h: number, m: number): boolean =>
      isInQuietHours(NIGHT, new Date(2026, 5, 1, h, m, 0));
    expect(inside(22, 59)).toBe(false);
    expect(inside(23, 0)).toBe(true);
    expect(inside(0, 30)).toBe(true);
    expect(inside(6, 59)).toBe(true);
    expect(inside(7, 0)).toBe(false);
  });

  it("treats a window whose start equals its end as no window", () => {
    expect(isInQuietHours({ start: "23:00", end: "23:00" }, new Date(2026, 5, 1, 23, 0, 0))).toBe(false);
  });

  it("holds a daily 23:00 routine until 07:00 and then fires it once", async () => {
    useTimezone(SHANGHAI);
    const dueAt = Date.parse("2026-06-01T23:00:00+08:00");
    const h = makeHarness(dueAt - 3_600_000, {
      canFire: () => !isInQuietHours(NIGHT, new Date(h.clock.value)),
    });
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-01 23:00",
      note: "夜间巡检",
      days: "1-7",
    });

    h.clock.value = dueAt;
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
    h.clock.value = Date.parse("2026-06-02T06:59:00+08:00");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);
    expect((await load(h.scheduler, timer.id)).status).toBe("pending");

    h.clock.value = Date.parse("2026-06-02T07:00:00+08:00");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    const after = await load(h.scheduler, timer.id);
    expect(after.runs).toBe(1);
    // Only the 07:00 run happened; the next slot is the same evening.
    expect(after.dueAt).toBe(Date.parse("2026-06-02T23:00:00+08:00"));
  });

  it("holds an hourly routine due in the window until 07:00 and then fires it once", async () => {
    useTimezone(SHANGHAI);
    const dueAt = Date.parse("2026-06-01T23:30:00+08:00");
    const h = makeHarness(dueAt - 3_600_000, {
      canFire: () => !isInQuietHours(NIGHT, new Date(h.clock.value)),
    });
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "2026-06-01 23:30",
      note: "每小时",
      repeat: "1h",
    });

    h.clock.value = dueAt;
    await h.scheduler.tick();
    h.clock.value = Date.parse("2026-06-02T06:00:00+08:00");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(0);

    h.clock.value = Date.parse("2026-06-02T07:00:00+08:00");
    await h.scheduler.tick();
    expect(h.batches).toHaveLength(1);
    const after = await load(h.scheduler, timer.id);
    expect(after.runs).toBe(1);
    expect(after.dueAt).toBe(Date.parse("2026-06-02T08:00:00+08:00"));
  });
});

describe("qa-timers: one-shot reminders and bad input", () => {
  it("rejects a reminder set in the past", async () => {
    const h = makeHarness(START);
    const error = await addError(h.scheduler, {
      botId: "main",
      when: "2026-01-01 09:00",
      note: "过去",
    });
    expect(error).toContain("10 秒之后");
  });

  it("rejects a reminder further than 30 days out and accepts exactly 30 days", async () => {
    const h = makeHarness(START);
    expect((await addOk(h.scheduler, { botId: "main", when: "30d", note: "一个月" })).dueAt).toBe(
      START + 30 * DAY_MS,
    );
    const error = await addError(h.scheduler, {
      botId: "main",
      when: "2027-10-01 09:00",
      note: "一年后",
    });
    expect(error).toContain("30 天");
    expect(await addError(h.scheduler, { botId: "main", when: "31d", note: "31 天" })).toContain("30 天");
  });

  it("rejects cron expressions: only durations, wall clocks and ISO times are accepted", async () => {
    const h = makeHarness(START);
    for (const when of ["*/5 * * * *", "0 9 * * 1-5", "@daily", "@every 1h", "every minute"]) {
      const error = await addError(h.scheduler, { botId: "main", when, note: "cron" });
      expect(error).toContain("无法识别的时间格式");
    }
    expect(await h.store.listAllPending()).toHaveLength(0);
  });

  it("accepts a 60 second repeat and fires it every minute", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "每分钟",
      repeat: "1m",
    });
    for (let run = 1; run <= 3; run += 1) {
      h.clock.value = timer.dueAt + (run - 1) * 60_000;
      await h.scheduler.tick();
      expect(h.batches).toHaveLength(run);
      const after = await load(h.scheduler, timer.id);
      expect(after.dueAt).toBe(timer.dueAt + run * 60_000);
    }
    expect(await addError(h.scheduler, { botId: "main", when: "1m", note: "太快", repeat: "30s" })).toContain(
      "60 秒",
    );
  });

  it("rejects a when that is closer than 10 seconds", async () => {
    const h = makeHarness(START);
    expect((await addOk(h.scheduler, { botId: "main", when: "10s", note: "刚好" })).dueAt).toBe(
      START + 10_000,
    );
    expect(await addError(h.scheduler, { botId: "main", when: "5s", note: "太快" })).toContain(
      "10 秒之后",
    );
  });
});

describe("qa-timers: two timers at once, edits during a run", () => {
  it("fires two bots' timers due at the same instant as two separate batches", async () => {
    const h = makeHarness(START);
    await h.store.insert(baseTimer("zeta-1", START + 60_000, { botId: "zeta" }));
    await h.store.insert(baseTimer("alpha-1", START + 60_000, { botId: "alpha" }));
    h.clock.value = START + 60_000;
    await h.scheduler.tick();
    expect(h.batches.map((batch) => batch.botId)).toEqual(["alpha", "zeta"]);
    expect(h.batches.every((batch) => batch.timers.length === 1)).toBe(true);
  });

  it("skips a same-instant timer the first run deleted before its own batch", async () => {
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
        delivered.push(timer.id);
        // The run of the first timer removes the other one before its turn. Both
        // are due at the same instant, so this does not assume which one it got.
        const other = timer.id === first.id ? second.id : first.id;
        expect(await scheduler.cancel(other)).toBe(true);
      },
    });
    h.clock.value = first.dueAt;
    await scheduler.tick();
    expect(delivered).toHaveLength(1);
    const firedId = delivered[0];
    if (firedId === undefined) throw new Error("nothing was delivered");
    const cancelledId = firedId === first.id ? second.id : first.id;
    expect((await load(scheduler, cancelledId)).status).toBe("cancelled");
    expect((await load(scheduler, firedId)).status).toBe("fired");
  });

  it("keeps a routine cancelled during its run cancelled", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "部署检查",
      repeat: "1d",
    });
    const started = deferred();
    const release = deferred();
    const scheduler = new Scheduler({
      store: h.store,
      now: () => h.clock.value,
      canFire: () => true,
      onFire: async () => {
        started.resolve();
        await release.promise;
      },
    });
    h.clock.value = timer.dueAt;
    const inFlight = scheduler.tick();
    await started.promise;
    expect(await scheduler.cancel(timer.id)).toBe(true);
    release.resolve();
    await inFlight;

    const after = await load(scheduler, timer.id);
    expect(after.status).toBe("cancelled");
    h.clock.value = timer.dueAt + DAY_MS;
    await scheduler.tick();
    expect((await load(scheduler, timer.id)).status).toBe("cancelled");
  });

  it("keeps a routine paused during its run paused and skips the next slot", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "部署检查",
      repeat: "1d",
    });
    const started = deferred();
    const release = deferred();
    const batches: FireBatch[] = [];
    const scheduler = new Scheduler({
      store: h.store,
      now: () => h.clock.value,
      canFire: () => true,
      onFire: async (batch) => {
        batches.push(batch);
        started.resolve();
        await release.promise;
      },
    });
    h.clock.value = timer.dueAt;
    const inFlight = scheduler.tick();
    await started.promise;
    expect((await scheduler.update(timer.id, { paused: true })).ok).toBe(true);
    release.resolve();
    await inFlight;

    const after = await load(scheduler, timer.id);
    expect(after.runs).toBe(1);
    expect(after.paused).toBe(true);
    h.clock.value = after.dueAt;
    await scheduler.tick();
    expect(batches).toHaveLength(1);
  });

  it("keeps a reschedule made during the run and does not advance it", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "部署检查",
      repeat: "1d",
    });
    const started = deferred();
    const release = deferred();
    const scheduler = new Scheduler({
      store: h.store,
      now: () => h.clock.value,
      canFire: () => true,
      onFire: async () => {
        started.resolve();
        await release.promise;
      },
    });
    h.clock.value = timer.dueAt;
    const inFlight = scheduler.tick();
    await started.promise;
    const moved = await scheduler.update(timer.id, { when: "3d" });
    expect(moved.ok).toBe(true);
    release.resolve();
    await inFlight;

    const after = await load(scheduler, timer.id);
    expect(after.runs).toBe(1);
    expect(after.dueAt).toBe(h.clock.value + 3 * DAY_MS);
  });

  it("keeps a routine deleted during a failing run deleted", async () => {
    const h = makeHarness(START);
    const timer = await addOk(h.scheduler, {
      botId: "main",
      when: "1m",
      note: "会失败",
      repeat: "1d",
    });
    const started = deferred();
    const release = deferred();
    const scheduler = new Scheduler({
      store: h.store,
      now: () => h.clock.value,
      canFire: () => true,
      onFire: async () => {
        started.resolve();
        await release.promise;
        throw new Error("子任务启动失败");
      },
    });
    h.clock.value = timer.dueAt;
    const inFlight = scheduler.tick();
    await started.promise;
    expect(await scheduler.cancel(timer.id)).toBe(true);
    release.resolve();
    await inFlight;

    const after = await load(scheduler, timer.id);
    expect(after.status).toBe("cancelled");
    expect(after.dueAt).toBe(timer.dueAt);
    expect(after.attempts).toBe(0);
  });
});
