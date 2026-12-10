import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalGate } from "../exec/gate.js";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { ApprovalsRepo } from "../store/approvals-repo.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { cardRoomFor, enterRoomTurn, roomTurnFor } from "../rooms/turn-context.js";
import { JobRuntime } from "./runtime.js";

/**
 * A background task started in a group carries that group: the cards its work raises must belong
 * to the room, not to the owner's private chat, even
 * though the room turn that started it is long over by the time the card appears.
 */

const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) closeQuietly(db);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

interface Harness {
  runtime: JobRuntime;
  gate: ApprovalGate;
  events: ServerEvent[];
}

function harness(): Harness {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-qf-jobs-"));
  directories.push(dataDir);
  const events: ServerEvent[] = [];
  const gate = new ApprovalGate({
    repo: new ApprovalsRepo(db),
    security: () => ({ approvalMode: "dangerous", dangerousCommands: ["rm -rf"], approvalTimeoutSec: 10 }),
    onEvent: (event) => {
      events.push(event);
      // The owner answers at once; the card only has to be raised in the right place.
      if (event.type === "approval.request") setTimeout(() => gate.resolve(event.approvalId, "deny"), 0);
    },
  });
  const runtime = new JobRuntime({ repo: new JobsRepo(db), dataDir, workspaceDir: dataDir, approvalGate: gate });
  return { runtime, gate, events };
}

async function settle(runtime: JobRuntime, id: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = runtime.get(id);
    if (job !== undefined && job.status !== "running") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("job did not finish");
}

describe("qf-rooms: a background task remembers its room", () => {
  it("raises the task's approval card in the room the task was started from", async () => {
    const { runtime, gate, events } = harness();
    const job = await runtime.startTask(
      "main",
      "agent",
      "后台子任务",
      async () => {
        // The room turn that started this task is over: only the task's own place is left.
        expect(roomTurnFor("main")).toBeUndefined();
        expect(cardRoomFor("main")).toBe("team");
        await gate.ensure("main", "rm -rf ./build");
        return { status: "failed" as const, text: "用户拒绝执行" };
      },
      { roomId: "team" },
    );
    await settle(runtime, job.id);

    const card = events.find((event) => event.type === "approval.request");
    expect(card?.type === "approval.request" ? card.roomId : undefined).toBe("team");
    // The room is only borrowed for the task: the bot's private chat is unaffected afterwards.
    expect(roomTurnFor("main")).toBeUndefined();
  });

  it("keeps a real turn's room when a background task of the same room runs beside it", async () => {
    const { runtime } = harness();
    const leave = enterRoomTurn("main", "team");
    const job = await runtime.startTask(
      "main",
      "agent",
      "后台子任务",
      async () => {
        expect(cardRoomFor("main")).toBe("team");
        return { status: "succeeded" as const, text: "好了" };
      },
      { roomId: "team" },
    );
    await settle(runtime, job.id);
    // The task's own bookkeeping must not take the running turn's room away.
    expect(roomTurnFor("main")).toBe("team");
    leave();
    expect(roomTurnFor("main")).toBeUndefined();
  });

  it("keeps a private task's card private while a group turn holds the session", async () => {
    const { runtime, gate, events } = harness();
    const leave = enterRoomTurn("main", "team");
    try {
      const job = await runtime.startTask(
        "main",
        "agent",
        "后台子任务",
        async () => {
          expect(cardRoomFor("main")).toBeUndefined();
          await gate.ensure("main", "rm -rf ./build");
          return { status: "failed" as const, text: "用户拒绝执行" };
        },
        {},
      );
      await settle(runtime, job.id);
    } finally {
      leave();
    }
    const card = events.find((event) => event.type === "approval.request");
    expect(card?.type === "approval.request" ? card.roomId : "missing").toBeUndefined();
  });

  it("a group task's room does not leak into the bot's private turn", async () => {
    const { runtime } = harness();
    let release: () => void = () => undefined;
    const job = await runtime.startTask(
      "main",
      "agent",
      "后台子任务",
      () => new Promise((resolve) => (release = () => resolve({ status: "succeeded" as const, text: "好了" }))),
      { roomId: "team" },
    );
    // Outside the task's own calls (the owner's private turn) nothing points at the group.
    expect(cardRoomFor("main")).toBeUndefined();
    release();
    await settle(runtime, job.id);
  });
});
