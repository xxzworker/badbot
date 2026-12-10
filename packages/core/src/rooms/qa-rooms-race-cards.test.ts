import { memoryCardsRepo } from "../store/test-helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { JsonObject } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession, type BotSession } from "../bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "../fake-provider.js";
import { ApprovalGate } from "../exec/gate.js";
import { eventRoomId } from "../session-pool.js";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { ApprovalsRepo } from "../store/approvals-repo.js";
import { RoomsRepo } from "../store/rooms-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { roomTurnFor } from "./turn-context.js";
import { textToolResult } from "../tools/result.js";
import { createRoomRuntime, type RoomMemberSession, type RoomRuntime } from "./runtime.js";
import { enterRoomTurn } from "./turn-context.js";
import { createAskUserGate } from "../tools/ask-user.js";
import { createRequestSecretGate } from "../tools/request-secret.js";

/**
 * Cards raised inside a group turn, on the real pi session (offline faux model): the owner must
 * see the approval where the work happens, and deleting the room must not leave the bot waiting
 * on a card nobody can answer.
 */

const openDbs: DatabaseSync[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) closeQuietly(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The approval card the group turn raises: one shell command the owner must confirm. */
function gatedTool(gate: ApprovalGate): ToolDefinition {
  return defineTool({
    name: "restart",
    label: "重启服务",
    description: "asks the owner before restarting the service",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      await gate.ensure("main", "systemctl restart pibot", "危险命令需要确认", signal);
      return textToolResult("重启完成");
    },
  });
}

/** A room member backed by the shared private session, wired the way the server wires it. */
function roomMember(roomId: string, session: BotSession): RoomMemberSession {
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    botId: session.botId,
    prompt: async (text, options) => {
      const off = session.subscribe((event) => {
        if (eventRoomId(event) !== roomId) return;
        for (const listener of listeners) listener(event);
      });
      try {
        await session.prompt(text, { roomId, ...(options?.attachments === undefined ? {} : { attachments: options.attachments }) });
      } finally {
        off();
      }
    },
    abort: async () => {
      await session.abort();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: async () => undefined,
  };
}

interface Harness {
  runtime: RoomRuntime;
  gate: ApprovalGate;
  session: BotSession;
  events: ServerEvent[];
  /** Everything the shared session emitted that belongs to no room. */
  privateEvents: ServerEvent[];
  repo: RoomsRepo;
}

async function harness(): Promise<Harness> {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-qa-room-cards-"));
  dirs.push(dataDir);
  const repo = new RoomsRepo(db);
  const events: ServerEvent[] = [];
  const gate = new ApprovalGate({
    repo: new ApprovalsRepo(db),
    security: () => ({ approvalMode: "every", dangerousCommands: [], approvalTimeoutSec: 30 }),
    dataDir,
    onEvent: (event) => events.push(event),
  });
  registerFakeProvider();
  setFakeProviderResponses([
    fauxAssistantMessage([fauxToolCall("restart", {} as JsonObject, { id: "r1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("重启完成"),
    fauxAssistantMessage("私聊也在"),
  ]);
  const session = await createPiBotSession({
    botId: "main",
    dataDir,
    model: "fake/echo",
    tools: [gatedTool(gate)],
  });
  const privateEvents: ServerEvent[] = [];
  session.subscribe((event) => {
    if (eventRoomId(event) === undefined) privateEvents.push(event);
  });
  const runtime = createRoomRuntime({
    repo,
    bots: {
      get(id: string): { id: string; name: string } | undefined {
        if (id === "main") return { id, name: "Main" };
        if (id === "bob") return { id, name: "Bob" };
        return undefined;
      },
    },
    dataDir,
    broadcast: (event) => events.push(event),
    createMemberSession: (roomId, botId) => {
      if (botId !== "main") {
        // The other member only ever says "nothing to add".
        return Promise.resolve<RoomMemberSession>({
          botId,
          prompt: async () => undefined,
          abort: async () => undefined,
          subscribe: () => () => undefined,
          dispose: async () => undefined,
        });
      }
      return Promise.resolve(roomMember(roomId, session));
    },
    // The server keeps the bot's private session for group turns.
    retainMemberSessions: true,
  });
  runtime.create({ id: "team", name: "协作", memberIds: ["main", "bob"], adminId: "bob", topic: "运维" });
  return { runtime, gate, session, events, privateEvents, repo };
}

function approvalRequests(events: readonly ServerEvent[]): Array<Extract<ServerEvent, { type: "approval.request" }>> {
  return events.flatMap((event) => (event.type === "approval.request" ? [event] : []));
}

function approvalResolutions(events: readonly ServerEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "approval.resolved" ? [`${event.approvalId}:${event.decision}`] : [],
  );
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 10_000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("qa-rooms-race: a card raised inside a group turn", () => {
  it("puts the room on the ask and secret cards too", async () => {
    const events: ServerEvent[] = [];
    const ask = createAskUserGate({ repo: memoryCardsRepo(), onEvent: (event) => events.push(event) });
    const secret = createRequestSecretGate({ repo: memoryCardsRepo(), onEvent: (event) => events.push(event) });
    const leave = enterRoomTurn("main", "team");
    try {
      ask.open({ botId: "main", askId: "a1", question: "用哪个方案？", options: ["A", "B"] });
      secret.open({ botId: "main", secretId: "s1", keyName: "GITHUB_TOKEN", reason: "推送" });
      expect(events.find((event) => event.type === "ask.request")).toMatchObject({ roomId: "team" });
      expect(events.find((event) => event.type === "secret.request")).toMatchObject({ roomId: "team" });
      // The owner writing in the private chat leaves a card the group is waiting on alone.
      expect(ask.skipPending("main", "private")).toBe(0);
      expect(secret.skipPending("main", "private")).toBe(0);
      expect(ask.resolve("a1", "A")).toBe(true);
      await expect(secret.resolve("s1", { decision: "provided", value: "tok" })).resolves.toBe(true);
    } finally {
      leave();
    }
  });

  it("belongs to the room, ignores a private message and answers the room", async () => {
    const h = await harness();
    await h.runtime.post({ roomId: "team", text: "@Main 重启一下服务" });
    await waitUntil(() => approvalRequests(h.events).length === 1, "the approval card");

    const card = approvalRequests(h.events)[0];
    expect(card?.roomId).toBe("team");
    expect(roomTurnFor("main")).toBe("team");

    // The owner types in the private chat instead of answering: the group's card stays open.
    expect(h.gate.skipPending("main", "private")).toBe(0);
    expect(approvalResolutions(h.events)).toEqual([]);

    // Answering the card lets the group turn finish, in the room.
    expect(card === undefined ? false : h.gate.resolve(card.approvalId, "allow")).toBe(true);
    await waitUntil(() => h.runtime.view("team")?.speakingBotIds.length === 0, "the group turn to end");
    const said = h.runtime
      .history("team")
      .messages.filter((message) => message.role === "assistant")
      .map((message) => message.text);
    // The empty row is the tool step's own row (the room shows the steps folded under it).
    expect(said).toEqual(["", "重启完成"]);
    expect(h.runtime.history("team").tools.map((tool) => tool.name)).toEqual(["restart"]);
    expect(approvalResolutions(h.events)).toEqual([`${card?.approvalId ?? "?"}:allow`]);
    await h.session.dispose();
  });

  it("closes when the room is deleted and the private chat still works afterwards", async () => {
    const h = await harness();
    await h.runtime.post({ roomId: "team", text: "@Main 重启一下服务" });
    await waitUntil(() => approvalRequests(h.events).length === 1, "the approval card");
    const card = approvalRequests(h.events)[0];
    if (card === undefined) throw new Error("no card");

    await h.runtime.delete("team");

    // The card the deleted room was waiting on is settled, so nothing waits for an answer that
    // can no longer be given.
    await waitUntil(() => approvalResolutions(h.events).length === 1, "the card to settle");
    // Settled as "skipped" (stored as deny): the command never ran.
    expect(approvalResolutions(h.events)[0]).toMatch(/:skipped$/);
    expect(h.gate.resolve(card.approvalId, "allow")).toBe(false);
    expect(h.runtime.view("team")).toBeUndefined();
    expect(h.repo.listRuntimeStates()).toEqual([]);

    // The same shared session is free again: the private chat answers, with no room on it.
    h.privateEvents.splice(0);
    await h.session.prompt("私聊一句");
    const answered = h.privateEvents.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" ? [event.message] : [],
    );
    expect(answered).toHaveLength(1);
    expect(answered[0]?.text).not.toBe("");
    expect(answered[0]?.roomId).toBeUndefined();
    expect(roomTurnFor("main")).toBeUndefined();
    await h.session.dispose();
  });
});
