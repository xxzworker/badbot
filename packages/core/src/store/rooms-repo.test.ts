import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { migrate } from "./migrations.js";
import { RoomsRepo } from "./rooms-repo.js";
import { closeQuietly } from "./test-helpers.js";
import { JobsRepo } from "./jobs-repo.js";

const openDbs: DatabaseSync[] = [];

function freshRepo(): RoomsRepo {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return new RoomsRepo(db);
}

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
});

function sampleRoom(id = "team") {
  return {
    id,
    name: "协作",
    avatar: "🏠",
    memberIds: ["alice", "bob"],
    adminId: "alice",
    topic: "修 bug",
    createdAt: 10,
    updatedAt: 10,
  };
}

describe("RoomsRepo", () => {
  it("returns the persisted client identity from a fresh history reader", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    repo.insertMessage({ id: "user-1", clientId: "client-1", roomId: "team", authorBotId: "", role: "user", text: "" });
    expect(repo.history("team").messages[0]?.clientId).toBe("client-1");
  });

  it("rolls back the room queue if acknowledging its job result fails", () => {
    const db = openDb(":memory:");
    openDbs.push(db);
    migrate(db);
    const repo = new RoomsRepo(db);
    repo.create(sampleRoom());
    const jobs = new JobsRepo(db);
    jobs.create({ id: "job-1", botId: "alice", title: "任务", kind: "agent", spec: {}, status: "succeeded" });
    db.exec("CREATE TRIGGER reject_job_receipt BEFORE UPDATE OF delivered_at ON jobs BEGIN SELECT RAISE(ABORT, 'disk failure'); END");
    expect(() => jobs.acceptResult("job-1", () => repo.setRuntimeState("team", {
      speakers: [], queue: ["alice"], paused: false, relayUsed: 0, round: 1,
      followUps: { alice: ["[JOB:done] 结果"] },
    }), 10)).toThrow("disk failure");
    expect(repo.getRuntimeState("team")).toBeUndefined();
    expect(jobs.get("job-1")?.deliveredAt).toBeNull();
  });

  it("creates, lists, updates and deletes rooms", () => {
    const repo = freshRepo();
    const created = repo.create(sampleRoom());
    expect(created).toMatchObject({
      id: "team",
      name: "协作",
      avatar: "🏠",
      memberIds: ["alice", "bob"],
      adminId: "alice",
      topic: "修 bug",
    });
    expect(repo.list()).toHaveLength(1);
    expect(repo.get("team")?.name).toBe("协作");

    const updated = repo.update("team", { name: "值班", topic: "", updatedAt: 20 });
    expect(updated?.name).toBe("值班");
    expect(updated?.topic).toBe("");
    expect(updated?.updatedAt).toBe(20);

    expect(repo.delete("team")).toBe(true);
    expect(repo.get("team")).toBeUndefined();
    expect(repo.list()).toEqual([]);
  });

  it("refuses a duplicate id", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    expect(() => repo.create(sampleRoom())).toThrow(/already exists/);
  });

  it("finds rooms by admin and by membership", () => {
    const repo = freshRepo();
    repo.create(sampleRoom("a"));
    repo.create({
      ...sampleRoom("b"),
      memberIds: ["bob", "carol"],
      adminId: "bob",
    });
    expect(repo.listByAdmin("alice").map((room) => room.id)).toEqual(["a"]);
    expect(repo.listContaining("bob").map((room) => room.id).sort()).toEqual(["a", "b"]);
  });

  it("persists messages and pages history newest-last", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    repo.insertMessage({
      id: "m1",
      roomId: "team",
      authorBotId: "",
      role: "user",
      text: "hello",
      createdAt: 1,
    });
    repo.insertMessage({
      id: "m2",
      roomId: "team",
      authorBotId: "alice",
      role: "assistant",
      text: "hi",
      attachments: [{ kind: "image", url: "/media/x.png", name: "x.png" }],
      createdAt: 2,
    });
    repo.insertMessage({
      id: "m3",
      roomId: "team",
      authorBotId: "",
      role: "system",
      text: "notice",
      createdAt: 3,
    });

    const all = repo.history("team");
    expect(all.hasMore).toBe(false);
    expect(all.messages.map((message) => message.id)).toEqual(["m1", "m2", "m3"]);
    expect(all.messages[0]?.botId).toBe("");
    expect(all.messages[0]?.roomId).toBe("team");
    expect(all.messages[0]?.origin).toBe("human");
    expect(all.messages[1]?.attachments).toEqual([
      { kind: "image", url: "/media/x.png", name: "x.png" },
    ]);

    const page = repo.history("team", { limit: 1 });
    expect(page.hasMore).toBe(true);
    expect(page.messages.map((message) => message.id)).toEqual(["m3"]);

    const older = repo.history("team", { before: 3, limit: 10 });
    expect(older.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(repo.lastMessageAt("team")).toBe(3);

    const unseen = repo.listMessagesSince("team", { createdAt: 1, id: "m1" });
    expect(unseen.map((row) => row.id)).toEqual(["m2", "m3"]);
  });

  it("keeps rows of one millisecond in insert order", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    // Ids are uuids in production, so their order says nothing about the order rows happened in.
    for (const [index, id] of ["m-c", "m-a", "m-b"].entries()) {
      repo.insertMessage({
        id,
        roomId: "team",
        authorBotId: index === 0 ? "" : "alice",
        role: index === 0 ? "user" : "assistant",
        text: id,
        createdAt: 7,
      });
    }

    expect(repo.history("team").messages.map((message) => message.id)).toEqual(["m-c", "m-a", "m-b"]);
    expect(repo.listMessagesSince("team").map((row) => row.id)).toEqual(["m-c", "m-a", "m-b"]);
  });

  it("pages equal timestamps using entry identity rather than UUID order", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    for (const id of ["m-c", "m-a", "m-b"]) {
      repo.insertMessage({ id, roomId: "team", authorBotId: "", role: "user", text: id, createdAt: 7 });
    }
    const first = repo.history("team", { limit: 1 });
    expect(first.messages.map((m) => m.id)).toEqual(["m-b"]);
    const second = repo.history("team", { limit: 1, before: { createdAt: 7, id: "m-b" } });
    expect(second.messages.map((m) => m.id)).toEqual(["m-a"]);
    expect(second.hasMore).toBe(true);
    const third = repo.history("team", { limit: 1, before: { createdAt: 7, id: "m-a" } });
    expect(third.messages.map((m) => m.id)).toEqual(["m-c"]);
    expect(third.hasMore).toBe(false);
  });

  it("counts a same-millisecond row as unseen when it was inserted after the cursor", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    const insert = (id: string): void => {
      repo.insertMessage({ id, roomId: "team", authorBotId: "", role: "user", text: id, createdAt: 7 });
    };
    insert("m-c");
    insert("m-b");
    // The member read the room up to the first row only.
    expect(repo.listMessagesSince("team", { createdAt: 7, id: "m-c" }).map((row) => row.id)).toEqual(["m-b"]);

    // A row inserted later can sort before the cursor's id; it is still unseen.
    insert("m-a");
    expect(repo.listMessagesSince("team", { createdAt: 7, id: "m-b" }).map((row) => row.id)).toEqual(["m-a"]);
  });

  it("falls back to the cursor's time when its own row is gone", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    repo.insertMessage({ id: "m1", roomId: "team", authorBotId: "", role: "user", text: "a", createdAt: 1 });
    repo.insertMessage({ id: "m2", roomId: "team", authorBotId: "", role: "user", text: "b", createdAt: 2 });
    expect(repo.listMessagesSince("team", { createdAt: 1, id: "gone" }).map((row) => row.id)).toEqual(["m2"]);
  });

  it("deletes messages with the room and keeps other rooms", () => {
    const repo = freshRepo();
    repo.create(sampleRoom("a"));
    repo.create(sampleRoom("b"));
    repo.insertMessage({
      id: "m1",
      roomId: "a",
      authorBotId: "",
      role: "user",
      text: "a",
      createdAt: 1,
    });
    repo.insertMessage({
      id: "m2",
      roomId: "b",
      authorBotId: "",
      role: "user",
      text: "b",
      createdAt: 1,
    });
    repo.delete("a");
    expect(repo.history("a").messages).toEqual([]);
    expect(repo.history("b").messages).toHaveLength(1);
  });

  it("stores, overwrites and clears per-member cursors", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    expect(repo.getCursor("team", "alice")).toBeUndefined();

    repo.setCursor("team", "alice", { createdAt: 5, id: "m5" });
    repo.setCursor("team", "bob", { createdAt: 6, id: "m6" });
    expect(repo.getCursor("team", "alice")).toEqual({ createdAt: 5, id: "m5" });
    expect(repo.getCursor("team", "bob")).toEqual({ createdAt: 6, id: "m6" });

    repo.setCursor("team", "alice", { createdAt: 9, id: "m9" });
    expect(repo.getCursor("team", "alice")).toEqual({ createdAt: 9, id: "m9" });

    repo.clearCursor("team", "alice");
    expect(repo.getCursor("team", "alice")).toBeUndefined();
    expect(repo.getCursor("team", "bob")).toEqual({ createdAt: 6, id: "m6" });

    repo.clearRoomCursors("team");
    expect(repo.getCursor("team", "bob")).toBeUndefined();
  });

  it("clears cursors with the room", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    repo.setCursor("team", "alice", { createdAt: 1, id: "m1" });
    repo.delete("team");
    expect(repo.getCursor("team", "alice")).toBeUndefined();
  });

  it("stores, overwrites and deletes room runtime state", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    expect(repo.getRuntimeState("team")).toBeUndefined();

    const state = {
      speakers: [{ botId: "alice", speakAfter: { createdAt: 5, id: "m5" } }],
      queue: ["bob"],
      paused: false,
      relayUsed: 1,
      round: 2,
      followUps: { bob: ["note"] },
    };
    repo.setRuntimeState("team", state);
    expect(repo.getRuntimeState("team")).toEqual(state);
    expect(repo.listRuntimeStates()).toEqual([{ roomId: "team", ...state }]);

    repo.setRuntimeState("team", {
      speakers: [],
      queue: [],
      paused: true,
      relayUsed: 4,
      round: 3,
      followUps: {},
    });
    expect(repo.getRuntimeState("team")).toEqual({
      speakers: [],
      queue: [],
      paused: true,
      relayUsed: 4,
      round: 3,
      followUps: {},
    });

    repo.deleteRuntimeState("team");
    expect(repo.getRuntimeState("team")).toBeUndefined();
    expect(repo.listRuntimeStates()).toEqual([]);
  });

  it("clears runtime state with the room", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    repo.setRuntimeState("team", {
      speakers: [{ botId: "alice" }],
      queue: ["bob"],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    repo.delete("team");
    expect(repo.getRuntimeState("team")).toBeUndefined();
  });

  it("stores a tool call under its message and updates it as it runs", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    const running = {
      id: "call-1",
      botId: "alice",
      roomId: "team",
      messageId: "m1",
      name: "bash",
      class: "activity" as const,
      summary: "bash: df -h",
      status: "running" as const,
      startedAt: 100,
    };
    repo.upsertTool("team", running);
    expect(repo.listTools("team", ["m1"])).toEqual([running]);

    const done = {
      ...running,
      status: "ok" as const,
      endedAt: 140,
      output: "/dev/sda1 54%",
      intent: "看一下磁盘",
    };
    repo.upsertTool("team", done);
    expect(repo.listTools("team", ["m1"])).toEqual([done]);
    // A page that does not hold the step's message does not carry the step.
    expect(repo.listTools("team", ["m2"])).toEqual([]);
  });

  it("drops a room's tool calls with its messages", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    repo.insertMessage({ id: "m1", roomId: "team", authorBotId: "alice", role: "assistant", text: "" });
    repo.upsertTool("team", {
      id: "call-1",
      botId: "alice",
      roomId: "team",
      messageId: "m1",
      name: "bash",
      class: "activity",
      summary: "bash: df -h",
      status: "ok",
      startedAt: 100,
    });
    repo.delete("team");
    expect(repo.listTools("team", ["m1"])).toEqual([]);
  });

  it("preserves generated metadata on attachments across room history reload", () => {
    const repo = freshRepo();
    repo.create(sampleRoom());
    const attachments = [
      {
        kind: "image" as const,
        url: "/api/v1/media/portrait.png",
        mimeType: "image/png",
        generated: { toolCallId: "call-1", prompt: "角色立绘", model: "gpt-image-1" },
      },
      {
        kind: "image" as const,
        url: "/api/v1/media/sheet.png",
        mimeType: "image/png",
        generated: { toolCallId: "call-2", prompt: "角色三视图" },
      },
    ];
    repo.insertMessage({
      id: "m1",
      roomId: "team",
      authorBotId: "alice",
      role: "assistant",
      text: "好了",
      attachments: [attachments[0]!],
    });
    repo.setMessageAttachments("team", "m1", attachments);
    expect(repo.history("team").messages[0]?.attachments).toEqual(attachments);
  });
});
