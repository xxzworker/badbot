import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalsRepo } from "./approvals-repo.js";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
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

describe("ApprovalsRepo.create", () => {
  it("creates a pending approval", () => {
    const repo = new ApprovalsRepo(freshDb());
    const approval = repo.create({
      id: "a1",
      botId: "b1",
      command: "rm -rf build",
      reason: "clean rebuild",
    });

    expect(approval.id).toBe("a1");
    expect(approval.botId).toBe("b1");
    expect(approval.command).toBe("rm -rf build");
    expect(approval.reason).toBe("clean rebuild");
    expect(approval.status).toBe("pending");
    expect(approval.resolvedAt).toBeNull();
    expect(approval.createdAt).toBeGreaterThan(0);
  });

  it("accepts an explicit creation timestamp", () => {
    const repo = new ApprovalsRepo(freshDb());
    const approval = repo.create({
      id: "a1",
      botId: "b1",
      command: "ls",
      reason: "check",
      createdAt: 123,
    });
    expect(approval.createdAt).toBe(123);
  });

  it("gets the created approval", () => {
    const repo = new ApprovalsRepo(freshDb());
    const created = repo.create({
      id: "a1",
      botId: "b1",
      command: "ls",
      reason: "check",
    });
    expect(repo.get("a1")).toEqual(created);
  });

  it("returns undefined for an unknown approval", () => {
    const repo = new ApprovalsRepo(freshDb());
    expect(repo.get("missing")).toBeUndefined();
  });

  it("rejects a duplicate id for the same user", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "a1", botId: "b1", command: "ls", reason: "check" });
    expect(() =>
      repo.create({ id: "a1", botId: "b1", command: "ls", reason: "check" }),
    ).toThrow("already exists");
  });

  it("allows the same approval id for different users", () => {
    const db = freshDb();
    const alice = new ApprovalsRepo(db, "alice");
    const bob = new ApprovalsRepo(db, "bob");
    alice.create({ id: "same", botId: "b1", command: "ls", reason: "alice" });
    bob.create({ id: "same", botId: "b1", command: "ls", reason: "bob" });

    expect(alice.get("same")?.reason).toBe("alice");
    expect(bob.get("same")?.reason).toBe("bob");
  });
});

describe("ApprovalsRepo.resolve", () => {
  it("allows a decision only once", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "a1", botId: "b1", command: "ls", reason: "check" });

    expect(repo.resolve("a1", "allow")).toBe(true);
    expect(repo.resolve("a1", "deny")).toBe(false);

    const approval = repo.get("a1");
    expect(approval?.status).toBe("allow");
    expect(typeof approval?.resolvedAt).toBe("number");
  });

  it("records a deny decision", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "a1", botId: "b1", command: "ls", reason: "check" });
    expect(repo.resolve("a1", "deny")).toBe(true);
    expect(repo.get("a1")?.status).toBe("deny");
  });

  it("returns false for an unknown approval", () => {
    const repo = new ApprovalsRepo(freshDb());
    expect(repo.resolve("missing", "allow")).toBe(false);
  });
});

describe("ApprovalsRepo.listPending", () => {
  it("lists pending approvals oldest first", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "new", botId: "b1", command: "ls", reason: "r", createdAt: 200 });
    repo.create({ id: "old", botId: "b1", command: "ls", reason: "r", createdAt: 100 });

    expect(repo.listPending().map((approval) => approval.id)).toEqual(["old", "new"]);
  });

  it("excludes resolved approvals", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "allowed", botId: "b1", command: "ls", reason: "r" });
    repo.create({ id: "pending", botId: "b1", command: "ls", reason: "r" });
    repo.resolve("allowed", "allow");

    expect(repo.listPending().map((approval) => approval.id)).toEqual(["pending"]);
  });

  it("lists only the current user's approvals", () => {
    const db = freshDb();
    const alice = new ApprovalsRepo(db, "alice");
    const bob = new ApprovalsRepo(db, "bob");
    alice.create({ id: "alice", botId: "b1", command: "ls", reason: "r" });
    bob.create({ id: "bob", botId: "b1", command: "ls", reason: "r" });

    expect(alice.listPending().map((approval) => approval.id)).toEqual(["alice"]);
  });
});

describe("ApprovalsRepo.expireOlderThan", () => {
  it("marks only approvals older than the limit as timeout", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "old", botId: "b1", command: "ls", reason: "r", createdAt: 1_000 });
    repo.create({ id: "young", botId: "b1", command: "ls", reason: "r", createdAt: 2_500 });

    expect(repo.expireOlderThan(1_000, 3_000)).toBe(1);
    const old = repo.get("old");
    expect(old?.status).toBe("timeout");
    expect(old?.resolvedAt).toBe(3_000);
    expect(repo.get("young")?.status).toBe("pending");
  });

  it("treats the cutoff itself as not yet expired", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "boundary", botId: "b1", command: "ls", reason: "r", createdAt: 2_000 });
    repo.create({ id: "older", botId: "b1", command: "ls", reason: "r", createdAt: 1_999 });

    expect(repo.expireOlderThan(1_000, 3_000)).toBe(1);
    expect(repo.get("boundary")?.status).toBe("pending");
    expect(repo.get("older")?.status).toBe("timeout");
  });

  it("does not touch already resolved approvals", () => {
    const repo = new ApprovalsRepo(freshDb());
    repo.create({ id: "allowed", botId: "b1", command: "ls", reason: "r", createdAt: 1_000 });
    repo.resolve("allowed", "allow");

    expect(repo.expireOlderThan(100, 10_000)).toBe(0);
    expect(repo.get("allowed")?.status).toBe("allow");
  });

  it("expires only the current user's approvals", () => {
    const db = freshDb();
    const alice = new ApprovalsRepo(db, "alice");
    const bob = new ApprovalsRepo(db, "bob");
    alice.create({ id: "alice", botId: "b1", command: "ls", reason: "r", createdAt: 1_000 });
    bob.create({ id: "bob", botId: "b1", command: "ls", reason: "r", createdAt: 1_000 });

    expect(alice.expireOlderThan(100, 10_000)).toBe(1);
    expect(alice.get("alice")?.status).toBe("timeout");
    expect(bob.get("bob")?.status).toBe("pending");
  });

  it("rejects a negative timeout", () => {
    const repo = new ApprovalsRepo(freshDb());
    expect(() => repo.expireOlderThan(-1, 0)).toThrow(RangeError);
  });
});

describe("ApprovalsRepo user isolation", () => {
  it("does not resolve another user's approval", () => {
    const db = freshDb();
    const alice = new ApprovalsRepo(db, "alice");
    const bob = new ApprovalsRepo(db, "bob");
    alice.create({ id: "shared", botId: "b1", command: "ls", reason: "r" });

    expect(bob.resolve("shared", "allow")).toBe(false);
    expect(bob.get("shared")).toBeUndefined();
    expect(alice.get("shared")?.status).toBe("pending");
  });
});

describe("ApprovalsRepo persistence", () => {
  it("persists approvals across close and reopen", () => {
    const temp = createTempDb();
    tempDbs.push(temp);
    const first = openDb(temp.path);
    migrate(first);
    new ApprovalsRepo(first).create({
      id: "persisted",
      botId: "b1",
      command: "ls",
      reason: "r",
    });
    closeQuietly(first);

    const second = openDb(temp.path);
    openDbs.push(second);
    migrate(second);
    expect(new ApprovalsRepo(second).get("persisted")?.command).toBe("ls");
  });
});
