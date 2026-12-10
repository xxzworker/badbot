import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { InboxRepo } from "./inbox-repo.js";
import { migrate, migrations } from "./migrations.js";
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

describe("InboxRepo", () => {
  it("claims durable receipts without creating inbox rows", () => {
    const repo = new InboxRepo(freshDb());
    expect(repo.claimReceipt("webhook:event")).toBe(true);
    expect(repo.claimReceipt("webhook:event")).toBe(false);
    expect(repo.listByBot("b1")).toEqual([]);
  });

  it("upgrades existing inbox rows without treating them as new channel receipts", () => {
    const db = openDb(":memory:");
    openDbs.push(db);
    migrate(db, migrations.filter((migration) => migration.version <= 26));
    const repo = new InboxRepo(db);
    repo.create({ id: "legacy", botId: "b1", text: "old message", origin: "feishu" });
    migrate(db);
    expect(repo.get("legacy")?.text).toBe("old message");
    expect(repo.claimChannelMessage({ id: "new", botId: "b1", text: "new", channelMessageId: "channel:event" })?.id).toBe("new");
  });
  it("rolls back the channel receipt when persisting the inbox row fails", () => {
    const db = freshDb();
    const repo = new InboxRepo(db);
    repo.create({ id: "occupied", botId: "b1", text: "existing" });
    expect(() => repo.claimChannelMessage({ id: "occupied", botId: "b1", text: "new", channelMessageId: "channel:event" })).toThrow();
    expect(repo.claimChannelMessage({ id: "new", botId: "b1", text: "new", channelMessageId: "channel:event" })?.id).toBe("new");
    expect(repo.claimChannelMessage({ id: "duplicate", botId: "b1", text: "new", channelMessageId: "channel:event" })).toBeUndefined();
    expect(new InboxRepo(db, "other").claimChannelMessage({ id: "other", botId: "b1", text: "new", channelMessageId: "channel:event" })?.id).toBe("other");
  });

  it("creates a queued message with defaults", () => {
    const repo = new InboxRepo(freshDb());
    const message = repo.create({ id: "i1", botId: "b1", text: "你好", createdAt: 1_000 });

    expect(message).toEqual({
      id: "i1",
      botId: "b1",
      kind: "user",
      text: "你好",
      attachments: null,
      clientId: null,
      origin: null,
      status: "queued",
      createdAt: 1_000,
      updatedAt: 1_000,
    });
  });

  it("stores attachments, clientId and origin", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({
      id: "i1",
      botId: "b1",
      text: "看图",
      attachments: [{ kind: "image", url: "/media/a.png", mimeType: "image/png" }],
      clientId: "c1",
      origin: "telegram",
    });

    const stored = repo.get("i1");
    expect(stored?.attachments).toEqual([{ kind: "image", url: "/media/a.png", mimeType: "image/png" }]);
    expect(stored?.clientId).toBe("c1");
    expect(stored?.origin).toBe("telegram");
  });

  it("rejects a duplicate id", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "i1", botId: "b1", text: "a" });
    expect(() => repo.create({ id: "i1", botId: "b1", text: "b" })).toThrow(/already exists/);
  });

  it("walks the status transitions of a delivered message", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "i1", botId: "b1", text: "a" });

    expect(repo.setStatus("i1", "running", 2_000)).toBe(true);
    expect(repo.get("i1")).toMatchObject({ status: "running", updatedAt: 2_000 });

    expect(repo.settleRunning("b1", "done", 3_000)).toBe(1);
    expect(repo.get("i1")).toMatchObject({ status: "done", updatedAt: 3_000 });
  });

  it("supports the pre-prompt sending marker and pending counts", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "sending", botId: "b1", text: "a", status: "sending" });
    repo.create({ id: "queued", botId: "b1", text: "b", status: "queued" });
    repo.create({ id: "done", botId: "b1", text: "c", status: "done" });

    expect(repo.listPending("b1").map((row) => row.id)).toEqual(["sending", "queued"]);
    expect(repo.countByStatus("sending")).toBe(1);
    expect(repo.countByStatus("queued")).toBe(1);
  });

  it("settles only the rows of the given bot", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "a", botId: "b1", text: "a", status: "running" });
    repo.create({ id: "b", botId: "b2", text: "b", status: "running" });

    expect(repo.settleRunning("b1", "failed")).toBe(1);
    expect(repo.get("a")?.status).toBe("failed");
    expect(repo.get("b")?.status).toBe("running");
  });

  it("returns queued messages per bot in arrival order", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "i3", botId: "b1", text: "third", createdAt: 300 });
    repo.create({ id: "i1", botId: "b1", text: "first", createdAt: 100 });
    repo.create({ id: "i2", botId: "b1", text: "second", createdAt: 200 });
    repo.create({ id: "other", botId: "b2", text: "other", createdAt: 50 });

    expect(repo.listQueued("b1").map((message) => message.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(repo.listByBot("b2").map((message) => message.id)).toEqual(["other"]);
  });

  it("uses insertion order when queued messages share a timestamp", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "z-first", botId: "b1", text: "一", createdAt: 10_000 });
    repo.create({ id: "a-second", botId: "b1", text: "二", createdAt: 10_000 });

    expect(repo.listQueued("b1").map((message) => message.text)).toEqual(["一", "二"]);
    expect(repo.listByStatus("b1", "queued").map((message) => message.text)).toEqual(["一", "二"]);
    expect(repo.listByBot("b1").map((message) => message.text)).toEqual(["一", "二"]);
  });

  it("uses the first rowid when bots share a status timestamp", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "first", botId: "z-bot", text: "一", status: "running", createdAt: 10_000 });
    repo.create({ id: "second", botId: "a-bot", text: "二", status: "running", createdAt: 10_000 });

    expect(repo.botsWithStatus("running")).toEqual(["z-bot", "a-bot"]);
  });

  it("interrupts every running row once and reports the affected bots", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "a", botId: "b1", text: "a", status: "running" });
    repo.create({ id: "b", botId: "b1", text: "b", status: "queued" });
    repo.create({ id: "c", botId: "b2", text: "c", status: "running" });

    expect(repo.interruptRunning(9_000)).toEqual(["b1", "b2"]);
    expect(repo.get("a")).toMatchObject({ status: "interrupted", updatedAt: 9_000 });
    expect(repo.get("b")?.status).toBe("queued");
    expect(repo.get("c")?.status).toBe("interrupted");

    // A second start with nothing running must not produce another notice.
    expect(repo.interruptRunning()).toEqual([]);
  });

  it("prunes settled rows older than the cutoff but keeps live ones", () => {
    const repo = new InboxRepo(freshDb());
    repo.create({ id: "old-done", botId: "b1", text: "a", status: "done", createdAt: 100 });
    repo.create({ id: "old-failed", botId: "b1", text: "b", status: "failed", createdAt: 100 });
    repo.create({ id: "old-interrupted", botId: "b1", text: "c", status: "interrupted", createdAt: 100 });
    repo.create({ id: "old-queued", botId: "b1", text: "d", status: "queued", createdAt: 100 });
    repo.create({ id: "old-running", botId: "b1", text: "e", status: "running", createdAt: 100 });
    repo.create({ id: "new-done", botId: "b1", text: "f", status: "done", createdAt: 900 });

    expect(repo.pruneSettled(500)).toBe(3);
    expect(repo.listByBot("b1").map((message) => message.id)).toEqual([
      "old-queued",
      "old-running",
      "new-done",
    ]);
  });

  it("persists across close and reopen", () => {
    const temp = createTempDb();
    tempDbs.push(temp);
    const first = openDb(temp.path);
    migrate(first);
    new InboxRepo(first).create({ id: "persisted", botId: "b1", text: "keep me" });
    closeQuietly(first);

    const second = openDb(temp.path);
    openDbs.push(second);
    migrate(second);
    expect(new InboxRepo(second).get("persisted")?.text).toBe("keep me");
  });
});
