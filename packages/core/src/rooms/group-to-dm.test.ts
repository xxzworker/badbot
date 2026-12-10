import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ChatMessage, ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { withRoomId } from "../session-events.js";
import { eventRoomId } from "../session-pool.js";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { RoomsRepo } from "../store/rooms-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { ASK_USER_TOOL_NAME } from "../tools/ask-user.js";
import { messageUserBubbleId } from "../tools/message-user.js";
import { createRoomRuntime, type RoomMemberSession, type RoomRuntime } from "./runtime.js";

/**
 * Which side sees what, checked against the wiring the server assembly uses for a room member:
 * the shared session stamps its turn with `withRoomId`, and only room-stamped events reach
 * RoomRuntime (`eventRoomId`). Everything else is what the owner's private chat receives.
 */
const dbs: DatabaseSync[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of dbs.splice(0).reverse()) closeQuietly(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function assistant(id: string, text: string): ChatMessage {
  return { id, botId: "alice", role: "assistant", text, createdAt: 1 };
}

function reply(id: string, text: string): ServerEvent[] {
  const message = assistant(id, text);
  return [
    { type: "message.start", message },
    { type: "message.end", botId: "alice", messageId: id, message },
  ];
}

function toolUpdate(id: string, name: string, summary: string, output: string): ServerEvent {
  return {
    type: "tool.update",
    tool: {
      id,
      botId: "alice",
      messageId: "a0",
      name,
      class: "activity",
      summary,
      status: "ok",
      output,
      startedAt: 1,
    },
  };
}

/** A member whose turn emits the scripted batches, routed exactly like the real session. */
class SharedSessionMember implements RoomMemberSession {
  readonly botId = "alice";
  readonly prompts: string[] = [];
  private readonly listeners = new Set<(event: ServerEvent) => void>();

  constructor(
    private readonly roomId: string,
    private readonly script: ServerEvent[][],
    readonly privateChat: ServerEvent[],
  ) {}

  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
    const batch = this.script[this.prompts.length - 1] ?? [];
    for (const event of withRoomId(batch, this.roomId)) {
      if (eventRoomId(event) === undefined) {
        this.privateChat.push(event);
        continue;
      }
      for (const listener of this.listeners) listener(event);
    }
  }

  async abort(): Promise<void> {}

  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {}
}

function harness(script: ServerEvent[][]) {
  const db = openDb(":memory:");
  migrate(db);
  dbs.push(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-group-to-dm-"));
  dirs.push(dataDir);
  const repo = new RoomsRepo(db);
  const events: ServerEvent[] = [];
  const privateChat: ServerEvent[] = [];
  const member = new SharedSessionMember("team", script, privateChat);
  let seq = 0;
  const runtime = createRoomRuntime({
    repo,
    bots: {
      get(id: string): { id: string; name: string } | undefined {
        if (id === "alice") return { id, name: "Alice" };
        if (id === "bob") return { id, name: "Bob" };
        return undefined;
      },
    },
    dataDir,
    broadcast: (event) => {
      events.push(event);
    },
    createMemberSession: async () => member,
    now: () => 100,
    newId: () => {
      seq += 1;
      return `row-${String(seq)}`;
    },
  });
  runtime.create({ id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice" });
  return { runtime, events, privateChat };
}

function roomTexts(runtime: RoomRuntime): string[] {
  return runtime
    .history("team")
    .messages.filter((message) => message.role === "assistant")
    .map((message) => message.text);
}

describe("group turn vs private chat", () => {
  it("keeps a message_user burst in the private chat and the reply in the room", async () => {
    const bubbleId = messageUserBubbleId("call-1");
    const { runtime, events, privateChat } = harness([
      [
        ...reply(bubbleId, "我开始处理了"),
        ...reply("a1", "收到，我去查。"),
      ],
    ]);

    await runtime.send({ roomId: "team", text: "@Alice 有人吗" });

    expect(privateChat.flatMap((event) => (event.type === "message.end" ? [event.message.text] : []))).toEqual([
      "我开始处理了",
    ]);
    expect(privateChat.every((event) => eventRoomId(event) === undefined)).toBe(true);
    expect(roomTexts(runtime)).toEqual(["收到，我去查。"]);
    expect(events.filter((event) => event.type === "message.end" && event.message.id === bubbleId)).toEqual([]);
  });

  it("sends ask_user and request_secret cards to the private chat, never into the room", async () => {
    const { runtime, events, privateChat } = harness([
      [
        { type: "ask.request", askId: "call-a", botId: "alice", question: "用哪个方案？", options: ["A", "B"] },
        { type: "ask.resolved", askId: "call-a", decision: "answered", answer: "A" },
        { type: "secret.request", secretId: "call-s", botId: "alice", keyName: "GITHUB_TOKEN", reason: "推送" },
        { type: "secret.resolved", secretId: "call-s", decision: "provided" },
        ...reply("a1", "按 A 方案做。"),
      ],
    ]);

    await runtime.send({ roomId: "team", text: "@Alice 你来选" });

    expect(
      privateChat.flatMap((event) =>
        event.type === "ask.request" || event.type === "secret.request" ? [event.type] : [],
      ),
    ).toEqual(["ask.request", "secret.request"]);
    expect(privateChat.every((event) => eventRoomId(event) === undefined)).toBe(true);
    expect(events.filter((event) => event.type === "ask.request" || event.type === "secret.request")).toEqual([]);
    expect(roomTexts(runtime)).toEqual(["按 A 方案做。"]);
  });

  it("shows the room that ask_user ran, but not the owner's answer", async () => {
    const { runtime, events } = harness([
      [
        toolUpdate("tool-ask", ASK_USER_TOOL_NAME, "问用户：用哪个方案？", "A 方案"),
        toolUpdate("tool-bash", "bash", "bash: ls", "a.txt"),
        ...reply("a1", "按 A 方案做。"),
      ],
    ]);

    await runtime.send({ roomId: "team", text: "@Alice 你来选" });

    const broadcast = events.flatMap((event) => (event.type === "tool.update" ? [event.tool] : []));
    const ask = broadcast.find((tool) => tool.id === "tool-ask");
    const bash = broadcast.find((tool) => tool.id === "tool-bash");
    expect(ask?.summary).toBe("问用户：用哪个方案？");
    expect(ask?.output).toBeUndefined();
    expect(bash?.output).toBe("a.txt");
    expect(runtime.history("team").tools.find((tool) => tool.id === "tool-ask")?.output).toBeUndefined();
  });
});
