import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { JobsRepo } from "./jobs-repo.js";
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

describe("JobsRepo", () => {
  it("creates a running job with defaults", () => {
    const repo = new JobsRepo(freshDb());
    const job = repo.create({
      id: "j1",
      botId: "b1",
      kind: "shell",
      title: "Deploy",
      spec: { command: "make deploy" },
    });

    expect(job).toEqual({
      id: "j1",
      botId: "b1",
      kind: "shell",
      title: "Deploy",
      status: "running",
      progress: null,
      spec: { command: "make deploy" },
      logPath: null,
      exitCode: null,
      ownerToken: null,
      startedAt: null,
      endedAt: null,
      deliveredAt: null,
    });
  });

  it("lists ended jobs whose result is still owed, within the window", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "live", botId: "b1", kind: "shell", title: "t", spec: {}, startedAt: 1 });
    repo.create({ id: "owed", botId: "b1", kind: "shell", title: "t", spec: {}, status: "succeeded", startedAt: 1, endedAt: 50 });
    repo.create({ id: "sent", botId: "b1", kind: "shell", title: "t", spec: {}, status: "failed", startedAt: 1, endedAt: 60, deliveredAt: 61 });
    repo.create({ id: "stale", botId: "b1", kind: "shell", title: "t", spec: {}, status: "unknown", startedAt: 1, endedAt: 5 });
    expect(repo.listUndelivered(10).map((job) => job.id)).toEqual(["owed"]);
    repo.update("owed", { deliveredAt: 70 });
    expect(repo.listUndelivered(10)).toEqual([]);
  });

  it("lists the logs of jobs that ended before a time", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "old", botId: "b1", kind: "shell", title: "t", spec: {}, status: "succeeded", logPath: "/x/old.log", startedAt: 1, endedAt: 5 });
    repo.create({ id: "new", botId: "b1", kind: "shell", title: "t", spec: {}, status: "succeeded", logPath: "/x/new.log", startedAt: 1, endedAt: 50 });
    repo.create({ id: "live", botId: "b1", kind: "shell", title: "t", spec: {}, logPath: "/x/live.log", startedAt: 1 });
    expect(repo.listLogsEndedBefore(10).map((job) => job.id)).toEqual(["old"]);
  });

  it("gets a created job", () => {
    const repo = new JobsRepo(freshDb());
    const created = repo.create({ id: "j1", botId: "b1", kind: "shell", title: "T", spec: 1 });
    expect(repo.get("j1")).toEqual(created);
  });

  it("returns undefined for an unknown job", () => {
    const repo = new JobsRepo(freshDb());
    expect(repo.get("missing")).toBeUndefined();
  });

  it("creates a job with explicit fields", () => {
    const repo = new JobsRepo(freshDb());
    const job = repo.create({
      id: "j1",
      botId: "b1",
      kind: "ssh",
      title: "Build",
      status: "succeeded",
      progress: 1,
      spec: { host: "example" },
      logPath: "/tmp/build.log",
      exitCode: 0,
      ownerToken: "tok",
      startedAt: 100,
      endedAt: 200,
    });

    expect(job.status).toBe("succeeded");
    expect(job.progress).toBe(1);
    expect(job.logPath).toBe("/tmp/build.log");
    expect(job.exitCode).toBe(0);
    expect(job.ownerToken).toBe("tok");
    expect(job.startedAt).toBe(100);
    expect(job.endedAt).toBe(200);
    expect(job.spec).toEqual({ host: "example" });
  });

  it("rejects a duplicate id for the same user", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "j1", botId: "b1", kind: "shell", title: "T", spec: null });
    expect(() =>
      repo.create({ id: "j1", botId: "b1", kind: "shell", title: "T", spec: null }),
    ).toThrow("already exists");
  });

  it("allows the same job id for different users", () => {
    const db = freshDb();
    const alice = new JobsRepo(db, "alice");
    const bob = new JobsRepo(db, "bob");
    alice.create({ id: "same", botId: "b1", kind: "shell", title: "Alice", spec: null });
    bob.create({ id: "same", botId: "b1", kind: "shell", title: "Bob", spec: null });

    expect(alice.get("same")?.title).toBe("Alice");
    expect(bob.get("same")?.title).toBe("Bob");
  });

  it("updates only the fields that were passed", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "j1", botId: "b1", kind: "shell", title: "Title", spec: null });

    expect(repo.update("j1", { status: "running", progress: 0.5 })).toBe(true);
    const job = repo.get("j1");
    expect(job?.title).toBe("Title");
    expect(job?.status).toBe("running");
    expect(job?.progress).toBe(0.5);
  });

  it("clears nullable fields when null is passed", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({
      id: "j1",
      botId: "b1",
      kind: "shell",
      title: "Title",
      spec: null,
      logPath: "/tmp/log",
      exitCode: 3,
    });

    expect(repo.update("j1", { logPath: null, exitCode: null })).toBe(true);
    expect(repo.get("j1")?.logPath).toBeNull();
    expect(repo.get("j1")?.exitCode).toBeNull();
  });

  it("records a terminal status and exit code", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "j1", botId: "b1", kind: "shell", title: "Title", spec: null });
    repo.update("j1", { status: "failed", exitCode: 2, endedAt: 500 });
    const job = repo.get("j1");
    expect(job?.status).toBe("failed");
    expect(job?.exitCode).toBe(2);
    expect(job?.endedAt).toBe(500);
  });

  it("returns false when updating a missing job", () => {
    const repo = new JobsRepo(freshDb());
    expect(repo.update("missing", { status: "failed" })).toBe(false);
  });

  it("returns false for an empty update", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "j1", botId: "b1", kind: "shell", title: "Title", spec: null });
    expect(repo.update("j1", {})).toBe(false);
  });

  it("lists jobs by bot newest first", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "old", botId: "b1", kind: "shell", title: "T", spec: null, startedAt: 100 });
    repo.create({ id: "new", botId: "b1", kind: "shell", title: "T", spec: null, startedAt: 300 });
    repo.create({ id: "mid", botId: "b1", kind: "shell", title: "T", spec: null, startedAt: 200 });
    repo.create({ id: "other", botId: "b2", kind: "shell", title: "T", spec: null });

    expect(repo.listByBot("b1").map((job) => job.id)).toEqual(["new", "mid", "old"]);
  });

  it("lists jobs by bot only for the current user", () => {
    const db = freshDb();
    const alice = new JobsRepo(db, "alice");
    const bob = new JobsRepo(db, "bob");
    alice.create({ id: "alice-job", botId: "b1", kind: "shell", title: "T", spec: null });
    bob.create({ id: "bob-job", botId: "b1", kind: "shell", title: "T", spec: null });

    expect(alice.listByBot("b1").map((job) => job.id)).toEqual(["alice-job"]);
  });

  it("lists only running jobs, oldest first", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({
      id: "later",
      botId: "b1",
      kind: "shell",
      title: "T",
      spec: null,
      status: "running",
      startedAt: 200,
    });
    repo.create({
      id: "earlier",
      botId: "b1",
      kind: "shell",
      title: "T",
      spec: null,
      status: "running",
      startedAt: 100,
    });
    repo.create({
      id: "done",
      botId: "b1",
      kind: "shell",
      title: "T",
      spec: null,
      status: "succeeded",
      startedAt: 50,
    });

    expect(repo.listRunning().map((job) => job.id)).toEqual(["earlier", "later"]);
  });

  it("lists running jobs only for the current user", () => {
    const db = freshDb();
    const alice = new JobsRepo(db, "alice");
    const bob = new JobsRepo(db, "bob");
    alice.create({ id: "alice-running", botId: "b1", kind: "shell", title: "T", spec: null });
    bob.create({ id: "bob-running", botId: "b1", kind: "shell", title: "T", spec: null });

    expect(alice.listRunning().map((job) => job.id)).toEqual(["alice-running"]);
  });

  it("marks running jobs unknown after restart and returns the count", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({ id: "running-1", botId: "b1", kind: "shell", title: "T", spec: null });
    repo.create({ id: "running-2", botId: "b1", kind: "shell", title: "T", spec: null });

    expect(repo.recoverAfterRestart()).toBe(2);
    expect(repo.get("running-1")?.status).toBe("unknown");
    expect(repo.get("running-2")?.status).toBe("unknown");
    expect(repo.listRunning()).toEqual([]);
  });

  it("leaves terminal jobs untouched during recovery", () => {
    const repo = new JobsRepo(freshDb());
    repo.create({
      id: "ok",
      botId: "b1",
      kind: "shell",
      title: "T",
      spec: null,
      status: "succeeded",
    });
    repo.create({
      id: "bad",
      botId: "b1",
      kind: "shell",
      title: "T",
      spec: null,
      status: "failed",
    });

    expect(repo.recoverAfterRestart()).toBe(0);
    expect(repo.get("ok")?.status).toBe("succeeded");
    expect(repo.get("bad")?.status).toBe("failed");
  });

  it("recovers only the current user's jobs", () => {
    const db = freshDb();
    const alice = new JobsRepo(db, "alice");
    const bob = new JobsRepo(db, "bob");
    alice.create({ id: "alice-job", botId: "b1", kind: "shell", title: "T", spec: null });
    bob.create({ id: "bob-job", botId: "b1", kind: "shell", title: "T", spec: null });

    expect(alice.recoverAfterRestart()).toBe(1);
    expect(alice.get("alice-job")?.status).toBe("unknown");
    expect(bob.get("bob-job")?.status).toBe("running");
  });

  it("persists jobs across close and reopen", () => {
    const temp = createTempDb();
    tempDbs.push(temp);
    const first = openDb(temp.path);
    migrate(first);
    new JobsRepo(first).create({
      id: "persisted",
      botId: "b1",
      kind: "shell",
      title: "T",
      spec: { a: 1 },
    });
    closeQuietly(first);

    const second = openDb(temp.path);
    openDbs.push(second);
    migrate(second);
    expect(new JobsRepo(second).get("persisted")?.spec).toEqual({ a: 1 });
  });
});
