import { describe, expect, it } from "vitest";
import { MemoryTimerStore } from "./memory-store.js";
import type { Timer } from "./types.js";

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
  return result;
}

describe("MemoryTimerStore", () => {
  it("inserts and reads a timer", async () => {
    const store = new MemoryTimerStore();
    const input = timer();
    await store.insert(input);
    expect(await store.get(input.id)).toEqual(input);
  });

  it("returns undefined for an unknown id", async () => {
    const store = new MemoryTimerStore();
    expect(await store.get("missing")).toBeUndefined();
  });

  it("rejects a duplicate id", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "dup" }));
    await expect(store.insert(timer({ id: "dup" }))).rejects.toThrow(
      "already exists",
    );
  });

  it("clones on insert", async () => {
    const store = new MemoryTimerStore();
    const input = timer({ id: "clone-in" });
    await store.insert(input);
    input.note = "mutated";
    expect((await store.get("clone-in"))?.note).toBe("note");
  });

  it("clones on get", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "clone-out" }));
    const first = await store.get("clone-out");
    if (first === undefined) {
      throw new Error("timer missing");
    }
    first.note = "mutated";
    expect((await store.get("clone-out"))?.note).toBe("note");
  });

  it("persists updates", async () => {
    const store = new MemoryTimerStore();
    const input = timer({ id: "upd" });
    await store.insert(input);
    await store.update({ ...input, status: "fired", runs: 1 });
    const stored = await store.get("upd");
    expect(stored?.status).toBe("fired");
    expect(stored?.runs).toBe(1);
  });

  it("rejects updating a missing timer", async () => {
    const store = new MemoryTimerStore();
    await expect(store.update(timer({ id: "missing" }))).rejects.toThrow(
      "not found",
    );
  });

  it("deletes a timer", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "del" }));
    await store.delete("del");
    expect(await store.get("del")).toBeUndefined();
  });

  it("treats deleting a missing timer as a no-op", async () => {
    const store = new MemoryTimerStore();
    await expect(store.delete("missing")).resolves.toBeUndefined();
  });

  it("lists only pending timers that are due, oldest first", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "late", dueAt: 500 }));
    await store.insert(timer({ id: "early", dueAt: 100 }));
    await store.insert(timer({ id: "future", dueAt: 5_000 }));
    await store.insert(timer({ id: "done", dueAt: 50, status: "fired" }));

    const due = await store.listPendingDue(1_000);
    expect(due.map((entry) => entry.id)).toEqual(["early", "late"]);
  });

  it("breaks dueAt ties by createdAt", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "newer", dueAt: 500, createdAt: 20 }));
    await store.insert(timer({ id: "older", dueAt: 500, createdAt: 10 }));
    const due = await store.listPendingDue(1_000);
    expect(due.map((entry) => entry.id)).toEqual(["older", "newer"]);
  });

  it("excludes non-pending statuses from due lookup", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "pending", dueAt: 10 }));
    await store.insert(timer({ id: "cancelled", dueAt: 10, status: "cancelled" }));
    await store.insert(timer({ id: "failed", dueAt: 10, status: "failed" }));
    const due = await store.listPendingDue(1_000);
    expect(due.map((entry) => entry.id)).toEqual(["pending"]);
  });

  it("lists timers by bot across all statuses, due first", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "b1-late", botId: "b1", dueAt: 900 }));
    await store.insert(timer({ id: "b1-early", botId: "b1", dueAt: 100 }));
    await store.insert(timer({ id: "b2", botId: "b2", dueAt: 50 }));
    const listed = await store.listByBot("b1");
    expect(listed.map((entry) => entry.id)).toEqual(["b1-early", "b1-late"]);
  });

  it("lists all pending timers across bots", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ id: "a", botId: "b1", dueAt: 300 }));
    await store.insert(timer({ id: "b", botId: "b2", dueAt: 100 }));
    await store.insert(timer({ id: "c", botId: "b3", dueAt: 200, status: "fired" }));
    const pending = await store.listAllPending();
    expect(pending.map((entry) => entry.id)).toEqual(["b", "a"]);
  });
});
