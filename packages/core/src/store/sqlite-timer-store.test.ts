import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryTimerStore } from "../timers/memory-store.js";
import { Scheduler } from "../timers/scheduler.js";
import type { Timer, TimerStore } from "../timers/types.js";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { SqliteTimerStore } from "./sqlite-timer-store.js";
import { closeQuietly, createTempDb, type TempDb } from "./test-helpers.js";

function timer(overrides: Partial<Timer> = {}): Timer {
  const result: Timer = {
    id: overrides.id ?? "t1",
    botId: overrides.botId ?? "b1",
    dueAt: overrides.dueAt ?? 1_000,
    note: overrides.note ?? "note",
    createdAt: overrides.createdAt ?? 0,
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
  if (overrides.lastFiredAt !== undefined) {
    result.lastFiredAt = overrides.lastFiredAt;
  }
  if (overrides.lastError !== undefined) {
    result.lastError = overrides.lastError;
  }
  if (overrides.lastErrorAt !== undefined) {
    result.lastErrorAt = overrides.lastErrorAt;
  }
  if (overrides.name !== undefined) {
    result.name = overrides.name;
  }
  if (overrides.lastResult !== undefined) {
    result.lastResult = overrides.lastResult;
  }
  return result;
}

const openDbs: DatabaseSync[] = [];
const tempDbs: TempDb[] = [];

it("keeps a weekday clock through delivery retries and a scheduler restart", async () => {
  const db = sqliteDb();
  let now = new Date(2026, 10, 17, 8).getTime();
  const makeScheduler = (fail: boolean): Scheduler => new Scheduler({
    store: new SqliteTimerStore(db), now: () => now, canFire: () => true,
    onFire: async () => { if (fail) throw new Error("delivery unavailable"); },
  });
  const first = makeScheduler(true);
  const added = await first.add({ botId: "b1", when: "2026-11-17 09:00", days: "1-5", note: "检查" });
  if (!added.ok) throw new Error(added.error);
  now = new Date(2026, 10, 17, 9, 2).getTime();
  await first.tick();
  now += 30_000;
  const second = makeScheduler(false);
  await second.tick();
  expect((await second.get(added.timer.id))?.dueAt).toBe(new Date(2026, 10, 18, 9).getTime());
  // An explicit owner reschedule replaces the clock anchor.
  expect((await second.update(added.timer.id, { when: "2026-11-18 10:00" })).ok).toBe(true);
  now = new Date(2026, 10, 18, 10, 2).getTime();
  await makeScheduler(true).tick();
  now += 30_000;
  await makeScheduler(false).tick();
  expect((await second.get(added.timer.id))?.dueAt).toBe(new Date(2026, 10, 19, 10).getTime());
});

function sqliteDb(): DatabaseSync {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
  for (const temp of tempDbs.splice(0)) {
    temp.cleanup();
  }
});

interface Harness {
  store: TimerStore;
  close(): void;
}

const harnessFactories: ReadonlyArray<{ name: string; make: () => Harness }> = [
  {
    name: "MemoryTimerStore",
    make: () => ({ store: new MemoryTimerStore(), close: () => undefined }),
  },
  {
    name: "SqliteTimerStore",
    make: () => {
      const db = openDb(":memory:");
      migrate(db);
      return { store: new SqliteTimerStore(db), close: () => closeQuietly(db) };
    },
  },
];

for (const factory of harnessFactories) {
  describe(`${factory.name} behavior`, () => {
    let harness: Harness;

    beforeEach(() => {
      harness = factory.make();
    });

    afterEach(() => {
      harness.close();
    });

    it("inserts and reads a timer", async () => {
      const input = timer();
      await harness.store.insert(input);
      expect(await harness.store.get(input.id)).toEqual(input);
    });

    it("returns undefined for an unknown id", async () => {
      expect(await harness.store.get("missing")).toBeUndefined();
    });

    it("rejects a duplicate id", async () => {
      await harness.store.insert(timer({ id: "dup" }));
      await expect(harness.store.insert(timer({ id: "dup" }))).rejects.toThrow(
        "already exists",
      );
    });

    it("clones on insert", async () => {
      const input = timer({ id: "clone-in" });
      await harness.store.insert(input);
      input.note = "mutated";
      expect((await harness.store.get("clone-in"))?.note).toBe("note");
    });

    it("clones on get", async () => {
      await harness.store.insert(timer({ id: "clone-out" }));
      const first = await harness.store.get("clone-out");
      if (first === undefined) {
        throw new Error("timer missing");
      }
      first.note = "mutated";
      expect((await harness.store.get("clone-out"))?.note).toBe("note");
    });

    it("persists updates", async () => {
      const input = timer({ id: "upd" });
      await harness.store.insert(input);
      await harness.store.update({ ...input, status: "fired", runs: 1 });
      const stored = await harness.store.get("upd");
      expect(stored?.status).toBe("fired");
      expect(stored?.runs).toBe(1);
    });

    it("persists name and lastResult", async () => {
      const input = timer({
        id: "named",
        name: "检查部署",
        lastResult: "没有新情况",
      });
      await harness.store.insert(input);
      expect(await harness.store.get("named")).toEqual(input);
      const cleared: Timer = { ...input, lastFiredAt: 70 };
      delete cleared.lastResult;
      await harness.store.update(cleared);
      const stored = await harness.store.get("named");
      expect(stored?.name).toBe("检查部署");
      expect(stored?.lastResult).toBeUndefined();
    });

    it("persists lastFiredAt and lastError", async () => {
      const input = timer({
        id: "err",
        lastFiredAt: 40,
        lastError: "boom",
        lastErrorAt: 50,
      });
      await harness.store.insert(input);
      expect(await harness.store.get("err")).toEqual(input);
      const cleared: Timer = { ...input, lastFiredAt: 60 };
      delete cleared.lastError;
      delete cleared.lastErrorAt;
      await harness.store.update(cleared);
      const stored = await harness.store.get("err");
      expect(stored?.lastFiredAt).toBe(60);
      expect(stored?.lastError).toBeUndefined();
      expect(stored?.lastErrorAt).toBeUndefined();
    });

    it("rejects updating a missing timer", async () => {
      await expect(harness.store.update(timer({ id: "missing" }))).rejects.toThrow(
        "not found",
      );
    });

    it("deletes a timer", async () => {
      await harness.store.insert(timer({ id: "del" }));
      await harness.store.delete("del");
      expect(await harness.store.get("del")).toBeUndefined();
    });

    it("treats deleting a missing timer as a no-op", async () => {
      await expect(harness.store.delete("missing")).resolves.toBeUndefined();
    });

    it("lists only pending timers that are due, oldest first", async () => {
      await harness.store.insert(timer({ id: "late", dueAt: 500 }));
      await harness.store.insert(timer({ id: "early", dueAt: 100 }));
      await harness.store.insert(timer({ id: "future", dueAt: 5_000 }));
      await harness.store.insert(timer({ id: "done", dueAt: 50, status: "fired" }));

      const due = await harness.store.listPendingDue(1_000);
      expect(due.map((entry) => entry.id)).toEqual(["early", "late"]);
    });

    it("breaks dueAt ties by createdAt", async () => {
      await harness.store.insert(timer({ id: "newer", dueAt: 500, createdAt: 20 }));
      await harness.store.insert(timer({ id: "older", dueAt: 500, createdAt: 10 }));
      const due = await harness.store.listPendingDue(1_000);
      expect(due.map((entry) => entry.id)).toEqual(["older", "newer"]);
    });

    it("breaks remaining ties by id", async () => {
      await harness.store.insert(timer({ id: "b", dueAt: 500, createdAt: 10 }));
      await harness.store.insert(timer({ id: "a", dueAt: 500, createdAt: 10 }));
      const due = await harness.store.listPendingDue(1_000);
      expect(due.map((entry) => entry.id)).toEqual(["a", "b"]);
    });

    it("excludes non-pending statuses from due lookup", async () => {
      await harness.store.insert(timer({ id: "pending", dueAt: 10 }));
      await harness.store.insert(timer({ id: "cancelled", dueAt: 10, status: "cancelled" }));
      await harness.store.insert(timer({ id: "failed", dueAt: 10, status: "failed" }));
      const due = await harness.store.listPendingDue(1_000);
      expect(due.map((entry) => entry.id)).toEqual(["pending"]);
    });

    it("lists timers by bot across all statuses, due first", async () => {
      await harness.store.insert(timer({ id: "b1-late", botId: "b1", dueAt: 900 }));
      await harness.store.insert(timer({ id: "b1-early", botId: "b1", dueAt: 100 }));
      await harness.store.insert(timer({ id: "b2", botId: "b2", dueAt: 50 }));
      const listed = await harness.store.listByBot("b1");
      expect(listed.map((entry) => entry.id)).toEqual(["b1-early", "b1-late"]);
    });

    it("lists all pending timers across bots", async () => {
      await harness.store.insert(timer({ id: "a", botId: "b1", dueAt: 300 }));
      await harness.store.insert(timer({ id: "b", botId: "b2", dueAt: 100 }));
      await harness.store.insert(timer({ id: "c", botId: "b3", dueAt: 200, status: "fired" }));
      const pending = await harness.store.listAllPending();
      expect(pending.map((entry) => entry.id)).toEqual(["b", "a"]);
    });

    it("round-trips repeatMs and maxRuns", async () => {
      const input = timer({ id: "repeat", repeatMs: 60_000, maxRuns: 5 });
      await harness.store.insert(input);
      expect(await harness.store.get("repeat")).toEqual(input);
    });

    it("omits absent optional fields", async () => {
      await harness.store.insert(timer({ id: "plain" }));
      const stored = await harness.store.get("plain");
      expect(stored).toEqual(timer({ id: "plain" }));
      expect(Object.prototype.hasOwnProperty.call(stored, "repeatMs")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(stored, "maxRuns")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(stored, "days")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(stored, "paused")).toBe(false);
    });

    it("round-trips days and paused", async () => {
      const input = timer({
        id: "weekdays",
        repeatMs: 86_400_000,
        days: [1, 3, 5],
        paused: true,
      });
      await harness.store.insert(input);
      expect(await harness.store.get("weekdays")).toEqual(input);
    });

    it("clones the days array in both directions", async () => {
      const input = timer({ id: "days-clone", days: [1, 2] });
      await harness.store.insert(input);
      input.days?.push(3);
      const stored = await harness.store.get("days-clone");
      expect(stored?.days).toEqual([1, 2]);
      stored?.days?.push(4);
      expect((await harness.store.get("days-clone"))?.days).toEqual([1, 2]);
    });

    it("clears days and paused on update", async () => {
      const input = timer({ id: "unpause", days: [1, 2], paused: true });
      await harness.store.insert(input);
      const { days: _days, paused: _paused, ...plain } = input;
      await harness.store.update(plain);

      const stored = await harness.store.get("unpause");
      expect(stored).toEqual(plain);
      expect(stored?.days).toBeUndefined();
      expect(stored?.paused).toBeUndefined();
    });
  });
}

describe("SqliteTimerStore user isolation", () => {
  it("does not return another user's timer by id", async () => {
    const db = sqliteDb();
    await new SqliteTimerStore(db, "alice").insert(timer({ id: "shared" }));
    expect(await new SqliteTimerStore(db, "bob").get("shared")).toBeUndefined();
  });

  it("allows the same timer id for different users", async () => {
    const db = sqliteDb();
    const alice = new SqliteTimerStore(db, "alice");
    const bob = new SqliteTimerStore(db, "bob");
    await alice.insert(timer({ id: "same", note: "alice" }));
    await bob.insert(timer({ id: "same", note: "bob" }));
    expect((await alice.get("same"))?.note).toBe("alice");
    expect((await bob.get("same"))?.note).toBe("bob");
  });

  it("filters listPendingDue by user", async () => {
    const db = sqliteDb();
    const alice = new SqliteTimerStore(db, "alice");
    const bob = new SqliteTimerStore(db, "bob");
    await alice.insert(timer({ id: "alice" }));
    await bob.insert(timer({ id: "bob", dueAt: 2_000 }));

    expect((await alice.listPendingDue(10_000)).map((entry) => entry.id)).toEqual(["alice"]);
  });

  it("filters listByBot by user", async () => {
    const db = sqliteDb();
    const alice = new SqliteTimerStore(db, "alice");
    const bob = new SqliteTimerStore(db, "bob");
    await alice.insert(timer({ id: "alice", botId: "b1" }));
    await bob.insert(timer({ id: "bob", botId: "b1" }));

    expect((await alice.listByBot("b1")).map((entry) => entry.id)).toEqual(["alice"]);
  });

  it("filters listAllPending by user", async () => {
    const db = sqliteDb();
    const alice = new SqliteTimerStore(db, "alice");
    const bob = new SqliteTimerStore(db, "bob");
    await alice.insert(timer({ id: "alice" }));
    await bob.insert(timer({ id: "bob" }));

    expect((await alice.listAllPending()).map((entry) => entry.id)).toEqual(["alice"]);
  });

  it("does not update another user's timer", async () => {
    const db = sqliteDb();
    const alice = new SqliteTimerStore(db, "alice");
    const bob = new SqliteTimerStore(db, "bob");
    await alice.insert(timer({ id: "shared", note: "original" }));

    await expect(
      bob.update(timer({ id: "shared", note: "hijacked" })),
    ).rejects.toThrow("not found");
    expect((await alice.get("shared"))?.note).toBe("original");
  });

  it("does not delete another user's timer", async () => {
    const db = sqliteDb();
    const alice = new SqliteTimerStore(db, "alice");
    const bob = new SqliteTimerStore(db, "bob");
    await alice.insert(timer({ id: "shared" }));

    await bob.delete("shared");
    expect(await alice.get("shared")).toBeDefined();
  });

  it("stores absent optional timers as NULL", async () => {
    const db = sqliteDb();
    await new SqliteTimerStore(db).insert(timer({ id: "plain" }));
    expect(
      db.prepare("SELECT repeat_ms, max_runs FROM timers WHERE id = ?").get("plain"),
    ).toEqual({ repeat_ms: null, max_runs: null });
  });

  it("defaults the user id to local", async () => {
    const db = sqliteDb();
    await new SqliteTimerStore(db).insert(timer({ id: "default" }));
    expect(
      db.prepare("SELECT user_id FROM timers WHERE id = ?").get("default"),
    ).toEqual({ user_id: "local" });
  });

  it("persists timers across close and reopen", async () => {
    const temp = createTempDb();
    tempDbs.push(temp);
    const first = openDb(temp.path);
    migrate(first);
    await new SqliteTimerStore(first).insert(timer({ id: "persisted" }));
    closeQuietly(first);

    const second = openDb(temp.path);
    openDbs.push(second);
    migrate(second);
    expect(await new SqliteTimerStore(second).get("persisted")).toEqual(
      timer({ id: "persisted" }),
    );
  });
});
