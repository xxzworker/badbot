import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { requestFingerprint, RequestsRepo } from "./requests-repo.js";
import { closeQuietly, createTempDb, type TempDb } from "./test-helpers.js";

const openDbs: DatabaseSync[] = [];
const tempDbs: TempDb[] = [];

function freshDb(): DatabaseSync {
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

describe("RequestsRepo.admit", () => {
  it("accepts a new request and stores it as pending for this run", () => {
    const db = freshDb();
    const repo = new RequestsRepo(db, "local", "run-a");

    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({ kind: "new" });
    expect(
      db.prepare("SELECT state, run_id, fingerprint, receipt_json FROM requests").get(),
    ).toEqual({
      state: "pending",
      run_id: "run-a",
      fingerprint: requestFingerprint({ task: "build" }),
      receipt_json: null,
    });
  });

  it("returns uncertain for a duplicate submit in the same process", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({ kind: "new" });
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({ kind: "uncertain" });
  });

  it("returns uncertain for a pending request from another run", () => {
    const db = freshDb();
    new RequestsRepo(db, "local", "run-a").admit("b1", "r1", { task: "build" });
    const restarted = new RequestsRepo(db, "local", "run-b");
    expect(restarted.admit("b1", "r1", { task: "build" })).toEqual({ kind: "uncertain" });
  });

  it("returns conflict for a different payload", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });
    expect(repo.admit("b1", "r1", { task: "deploy" })).toEqual({ kind: "conflict" });
  });

  it("does not overwrite the stored fingerprint on conflict", () => {
    const db = freshDb();
    const repo = new RequestsRepo(db, "local", "run-a");
    const original = { task: "build" };
    repo.admit("b1", "r1", original);
    repo.admit("b1", "r1", { task: "other" });

    expect(
      db.prepare("SELECT fingerprint FROM requests WHERE bot_id = ? AND request_id = ?").get(
        "b1",
        "r1",
      ),
    ).toEqual({ fingerprint: requestFingerprint(original) });
  });

  it("returns conflict even after the original request completed", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });
    repo.complete("b1", "r1", { ok: true });
    expect(repo.admit("b1", "r1", { task: "deploy" })).toEqual({ kind: "conflict" });
  });

  it("treats reordered object keys as the same payload", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { a: 1, b: 2 });
    expect(repo.admit("b1", "r1", { b: 2, a: 1 })).toEqual({ kind: "uncertain" });
  });

  it("treats reordered nested keys as the same payload", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { outer: { b: 2, a: 1 } });
    repo.complete("b1", "r1", "ok");
    expect(repo.admit("b1", "r1", { outer: { a: 1, b: 2 } })).toEqual({
      kind: "replay",
      receipt: "ok",
    });
  });

  it("treats array order as significant", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", [1, 2]);
    expect(repo.admit("b1", "r1", [2, 1])).toEqual({ kind: "conflict" });
  });

  it("treats different primitive types as different payloads", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", 1);
    expect(repo.admit("b1", "r1", "1")).toEqual({ kind: "conflict" });
  });

  it("keeps different request ids independent", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    expect(repo.admit("b1", "r1", { n: 1 })).toEqual({ kind: "new" });
    expect(repo.admit("b1", "r2", { n: 1 })).toEqual({ kind: "new" });
  });
});

describe("RequestsRepo.complete", () => {
  it("turns a pending request into a replay with its receipt", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });

    expect(repo.complete("b1", "r1", { ok: true, value: 7 })).toBe(true);
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({
      kind: "replay",
      receipt: { ok: true, value: 7 },
    });
  });

  it("can complete a request only once", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });

    expect(repo.complete("b1", "r1", "first")).toBe(true);
    expect(repo.complete("b1", "r1", "second")).toBe(false);
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({
      kind: "replay",
      receipt: "first",
    });
  });

  it("returns false when completing an unknown request", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    expect(repo.complete("b1", "missing", null)).toBe(false);
  });

  it("replays null when the receipt was undefined", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });
    repo.complete("b1", "r1", undefined);
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({
      kind: "replay",
      receipt: null,
    });
  });
});

describe("RequestsRepo.abandon", () => {
  it("removes a pending request so it can be submitted again", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });

    expect(repo.abandon("b1", "r1")).toBe(true);
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({ kind: "new" });
  });

  it("does not remove a completed request", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    repo.admit("b1", "r1", { task: "build" });
    repo.complete("b1", "r1", "ok");

    expect(repo.abandon("b1", "r1")).toBe(false);
    expect(repo.admit("b1", "r1", { task: "build" })).toEqual({
      kind: "replay",
      receipt: "ok",
    });
  });

  it("returns false for an unknown request", () => {
    const repo = new RequestsRepo(freshDb(), "local", "run-a");
    expect(repo.abandon("b1", "missing")).toBe(false);
  });
});

describe("RequestsRepo crash recovery", () => {
  it("returns uncertain after a reopen with a new run id", () => {
    const temp = createTempDb();
    tempDbs.push(temp);

    const first = openDb(temp.path);
    migrate(first);
    expect(new RequestsRepo(first, "local", "run-a").admit("b1", "r1", { n: 1 })).toEqual({
      kind: "new",
    });
    closeQuietly(first);

    const second = openDb(temp.path);
    openDbs.push(second);
    migrate(second);
    expect(new RequestsRepo(second, "local", "run-b").admit("b1", "r1", { n: 1 })).toEqual({
      kind: "uncertain",
    });
  });
});

describe("RequestsRepo user isolation", () => {
  it("keeps the same request id separate per user", () => {
    const db = freshDb();
    const alice = new RequestsRepo(db, "alice", "run-a");
    const bob = new RequestsRepo(db, "bob", "run-b");

    expect(alice.admit("b1", "r1", { n: 1 })).toEqual({ kind: "new" });
    expect(bob.admit("b1", "r1", { n: 1 })).toEqual({ kind: "new" });

    alice.complete("b1", "r1", { ok: true });
    expect(alice.admit("b1", "r1", { n: 1 })).toEqual({
      kind: "replay",
      receipt: { ok: true },
    });
    expect(bob.admit("b1", "r1", { n: 1 })).toEqual({ kind: "uncertain" });
  });
});

describe("requestFingerprint", () => {
  it("is a 64 character lowercase hex digest", () => {
    expect(requestFingerprint({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable across key order", () => {
    expect(requestFingerprint({ a: 1, b: 2 })).toBe(requestFingerprint({ b: 2, a: 1 }));
  });

  it("changes when array order changes", () => {
    expect(requestFingerprint([1, 2])).not.toBe(requestFingerprint([2, 1]));
  });

  it("rejects payloads that JSON cannot represent", () => {
    expect(() => requestFingerprint(undefined)).toThrow(TypeError);
  });
});
