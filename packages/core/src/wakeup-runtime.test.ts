import { describe, expect, it } from "vitest";
import { isInQuietHours } from "./quiet-hours.js";
import { MemoryTimerStore } from "./timers/memory-store.js";
import { Scheduler } from "./timers/scheduler.js";
import type { FireBatch } from "./timers/scheduler.js";
import type { Timer } from "./timers/types.js";
import { formatWakeupFollowUp, formatWakeupWhen } from "./wakeup-format.js";

const START = Date.UTC(2026, 9, 29, 1, 0, 0);

describe("wakeup delivery policy", () => {
  it("fires when idle and injects a single [WAKEUP] follow-up", async () => {
    const store = new MemoryTimerStore();
    const clock = { value: START };
    const blocked = new Set<string>();
    const delivered: string[] = [];
    const scheduler = new Scheduler({
      store,
      now: () => clock.value,
      canFire: (botId) => !blocked.has(botId),
      onFire: async (batch) => {
        delivered.push(formatWakeupFollowUp(batch));
      },
      pollMs: 60_000,
    });
    const added = await scheduler.add({ botId: "main", when: "10m", note: "检查部署" });
    expect(added.ok).toBe(true);
    clock.value = START + 10 * 60_000;
    await scheduler.tick();
    expect(delivered).toEqual(["[WAKEUP] 检查部署"]);
  });

  it("defers while busy and fires later", async () => {
    const store = new MemoryTimerStore();
    const clock = { value: START };
    const blocked = new Set<string>(["main"]);
    const batches: FireBatch[] = [];
    const scheduler = new Scheduler({
      store,
      now: () => clock.value,
      canFire: (botId) => !blocked.has(botId),
      onFire: async (batch) => {
        batches.push(batch);
      },
    });
    await scheduler.add({ botId: "main", when: "10m", note: "忙" });
    clock.value = START + 10 * 60_000;
    await scheduler.tick();
    expect(batches).toEqual([]);
    const still = (await scheduler.list("main")).filter((timer) => timer.status === "pending");
    expect(still).toHaveLength(1);
    blocked.delete("main");
    await scheduler.tick();
    expect(batches).toHaveLength(1);
  });

  it("treats quiet hours as cannot-fire so the timer is deferred", async () => {
    const hours = { start: "22:00", end: "08:00" };
    const inside = new Date(2026, 9, 29, 23, 0, 0);
    expect(isInQuietHours(hours, inside)).toBe(true);
    const store = new MemoryTimerStore();
    const clock = { value: inside.getTime() };
    let fired = 0;
    const scheduler = new Scheduler({
      store,
      now: () => clock.value,
      canFire: () => !isInQuietHours(hours, new Date(clock.value)),
      onFire: async () => {
        fired += 1;
      },
    });
    const timer: Timer = {
      id: "t1",
      botId: "main",
      dueAt: clock.value - 1_000,
      note: "夜里",
      createdAt: clock.value - 2_000,
      status: "pending",
      attempts: 0,
      runs: 0,
    };
    await store.insert(timer);
    await scheduler.tick();
    expect(fired).toBe(0);
    clock.value = new Date(2026, 9, 30, 8, 0, 0).getTime();
    await scheduler.tick();
    expect(fired).toBe(1);
  });

  it("fires missed-on-restart timers one at a time as late follow-ups", async () => {
    const store = new MemoryTimerStore();
    const clock = { value: START };
    const notes: string[] = [];
    const scheduler = new Scheduler({
      store,
      now: () => clock.value,
      canFire: () => true,
      onFire: async (batch) => {
        notes.push(formatWakeupFollowUp(batch));
      },
      catchUpGraceMs: 60_000,
    });
    await store.insert({
      id: "a",
      botId: "main",
      dueAt: START - 5 * 60_000,
      note: "查邮件",
      createdAt: START - 6 * 60_000,
      status: "pending",
      attempts: 0,
      runs: 0,
    });
    await store.insert({
      id: "b",
      botId: "main",
      dueAt: START - 4 * 60_000,
      note: "看部署",
      createdAt: START - 5 * 60_000,
      status: "pending",
      attempts: 0,
      runs: 0,
    });
    await scheduler.start();
    scheduler.stop();
    const dueA = formatWakeupWhen(START - 5 * 60_000);
    const dueB = formatWakeupWhen(START - 4 * 60_000);
    expect(notes).toEqual([
      `[WAKEUP] 补发（原定 ${dueA}，晚了 5 分钟）：查邮件`,
      `[WAKEUP] 补发（原定 ${dueB}，晚了 4 分钟）：看部署`,
    ]);
  });
});
