import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ChatMessage, ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { RoomsRepo } from "../store/rooms-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import {
  createRoomRuntime,
  type RoomMemberSession,
  type RoomPromptOptions,
  type RoomRuntime,
} from "./runtime.js";

/**
 * Ordering questions for group chats.
 * The clock here is frozen and the ids are not in generate order, which is what a real
 * `Date.now()` plus `randomUUID()` produces: several rows in the same millisecond whose
 * uuid order has nothing to do with the order they happened in.
 */

const openDbs: DatabaseSync[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) {
    closeQuietly(db);
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Ids out of lexical order, like randomUUID(): insert 3rd sorts first. */
const IDS = ["row-4", "row-1", "row-3", "row-0", "row-2", "row-9", "row-5", "row-8", "row-6", "row-7"];

class ScriptedMember implements RoomMemberSession {
  readonly prompts: string[] = [];
  disposed = false;
  aborted = false;
  private readonly listeners = new Set<(event: ServerEvent) => void>();
  private wait: (() => void) | undefined;
  private hangRemaining: number;

  constructor(
    readonly botId: string,
    private readonly reply: (prompt: string) => string,
    hang: boolean,
  ) {
    this.hangRemaining = hang ? 1 : 0;
  }

  async prompt(text: string, _options?: RoomPromptOptions): Promise<void> {
    this.aborted = false;
    this.prompts.push(text);
    if (this.hangRemaining > 0) {
      this.hangRemaining -= 1;
      await new Promise<void>((resolve) => {
        this.wait = resolve;
      });
      if (this.aborted) return;
    }
    const answer = this.reply(text);
    const parts = answer === "NO_REPLY" ? [] : answer.split("\n---\n");
    for (const [index, body] of parts.entries()) {
      const id = `${this.botId}-${String(this.prompts.length)}-${String(index)}`;
      if (body.startsWith("NOTICE:")) {
        // A session notice (loop guard): the session stamps its own clock, the room has its own.
        const message: ChatMessage = {
            id,
            botId: this.botId,
            role: "system",
            text: body.slice("NOTICE:".length),
            createdAt: 1,
        };
        this.emit({ type: "message.start", message });
        this.emit({ type: "message.end", botId: this.botId, messageId: id, message });
        continue;
      }
      const message: ChatMessage = { id, botId: this.botId, role: "assistant", text: body, createdAt: 1 };
      this.emit({ type: "message.start", message });
      this.emit({ type: "message.end", botId: this.botId, roomId: "", messageId: id, message });
    }
    if (answer === "NO_REPLY") this.emit({ type: "bot.activity", botId: this.botId, activity: null });
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.release();
  }

  release(): void {
    const wait = this.wait;
    this.wait = undefined;
    wait?.();
  }

  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  private emit(event: ServerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface OrderHarness {
  runtime: RoomRuntime;
  repo: RoomsRepo;
  events: ServerEvent[];
  members: Map<string, ScriptedMember>;
  replies: Map<string, (prompt: string) => string>;
}

function orderHarness(
  options: { hang?: string; memberIds?: string[]; adminId?: string; at?: number } = {},
): OrderHarness {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-room-order-"));
  dirs.push(dataDir);
  const repo = new RoomsRepo(db);
  const events: ServerEvent[] = [];
  const members = new Map<string, ScriptedMember>();
  const replies = new Map<string, (prompt: string) => string>();
  const names = new Map([
    ["alice", "Alice"],
    ["bob", "Bob"],
    ["cara", "Cara"],
  ]);
  let seq = 0;
  const runtime = createRoomRuntime({
    repo,
    bots: {
      get(id: string): { id: string; name: string } | undefined {
        const name = names.get(id);
        return name === undefined ? undefined : { id, name };
      },
    },
    dataDir,
    broadcast: (event) => {
      events.push(event);
    },
    createMemberSession: (_roomId, botId) => {
      const existing = members.get(botId);
      if (existing !== undefined) return Promise.resolve<RoomMemberSession>(existing);
      const member = new ScriptedMember(
        botId,
        // Every new line wakes everyone; a member with nothing to answer (no owner line, no @) stays silent.
        (prompt) =>
          prompt.includes("[群聊消息 · 用户]") || prompt.includes(`@${names.get(botId) ?? botId}`)
            ? (replies.get(botId)?.(prompt) ?? "ok")
            : "NO_REPLY",
        options.hang === botId,
      );
      members.set(botId, member);
      return Promise.resolve<RoomMemberSession>(member);
    },
    // Frozen clock: every row of a fast turn lands in the same millisecond.
    now: () => options.at ?? 1000,
    newId: () => {
      const id = IDS[seq % IDS.length] ?? "row-x";
      seq += 1;
      return id;
    },
  });
  runtime.create({
    id: "team",
    name: "协作",
    memberIds: options.memberIds ?? ["alice", "bob"],
    adminId: options.adminId ?? "alice",
    topic: "修 bug",
  });
  return { runtime, repo, events, members, replies };
}

function texts(runtime: RoomRuntime): string[] {
  return runtime.history("team").messages.map((message) => message.text);
}

function assistantTexts(runtime: RoomRuntime): string[] {
  return runtime
    .history("team")
    .messages.filter((message) => message.role === "assistant")
    .map((message) => message.text);
}

function pushedAssistantTexts(events: readonly ServerEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
  );
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("room message order", () => {
  it("keeps same-millisecond rows in the order they were posted", async () => {
    const { runtime, events, replies } = orderHarness();
    replies.set("alice", () => "第一句\n---\n第二句\n---\n第三句");
    replies.set("bob", () => "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice 说三句" });

    // What the browser was pushed, in push order.
    expect(pushedAssistantTexts(events)).toEqual(["第一句", "第二句", "第三句"]);
    // What it renders after a refresh: the same transcript, so the same order.
    expect(texts(runtime)).toEqual(["@Alice 说三句", "第一句", "第二句", "第三句"]);
  });

  it("prompts the next member with same-millisecond rows oldest first", async () => {
    const { runtime, members, replies } = orderHarness();
    replies.set("alice", () => "第一句\n---\n第二句\n---\n第三句");
    replies.set("bob", () => "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@所有人 说三句" });

    // Bob reads Alice's lines over one or two turns; the rows keep their order across them.
    const prompt = (members.get("bob")?.prompts ?? []).join("\n");
    const at = (needle: string): number => prompt.indexOf(needle);
    expect(at("[群聊消息 · 用户]\n@所有人 说三句")).toBeGreaterThanOrEqual(0);
    expect(at("[群聊消息 · Alice]\n第一句")).toBeGreaterThan(at("[群聊消息 · 用户]\n@所有人 说三句"));
    expect(at("第一句")).toBeLessThan(at("第二句"));
    expect(at("第二句")).toBeLessThan(at("第三句"));
  });

  it("still shows a member same-millisecond rows posted after its cursor", async () => {
    const { runtime, members, replies } = orderHarness();
    let bobTurns = 0;
    replies.set("bob", () => {
      bobTurns += 1;
      return bobTurns === 1 ? "收到" : "NO_REPLY";
    });
    replies.set("alice", () => "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Bob 第一条" });
    const before = members.get("bob")?.prompts.length ?? 0;

    // Another member posts in the same millisecond as Bob's cursor row, then Bob is woken.
    runtime.postFromBot("team", "alice", "临时补充");
    await runtime.waitForRounds();
    await runtime.send({ roomId: "team", text: "@Bob 第二条" });

    const later = (members.get("bob")?.prompts ?? []).slice(before).join("\n");
    expect(later).toContain("临时补充");
    expect(later).toContain("第二条");
    expect(later.indexOf("临时补充")).toBeLessThan(later.indexOf("第二条"));
  });

  it("starts a member woken by a post only after that post is stored and pushed", async () => {
    const { runtime, events, members, replies } = orderHarness();
    let seenWhenBobStarted: string[] = [];
    let pushedWhenBobStarted: string[] = [];
    replies.set("bob", () => {
      seenWhenBobStarted = texts(runtime);
      pushedWhenBobStarted = pushedAssistantTexts(events);
      return "我来";
    });
    runtime.postFromBot("team", "alice", "交给 @Bob 了");
    await runtime.waitForRounds();

    expect(seenWhenBobStarted).toEqual(["交给 @Bob 了"]);
    expect(pushedWhenBobStarted).toEqual(["交给 @Bob 了"]);
    expect(members.get("bob")?.prompts[0]).toContain("[群聊消息 · Alice]\n交给 @Bob 了");
    expect(assistantTexts(runtime)).toEqual(["交给 @Bob 了", "我来"]);
  });

  it("keeps each member's bubbles in order when turns overlap, and pushes what it stores", async () => {
    const { runtime, events, replies } = orderHarness();
    replies.set("alice", () => "a1\n---\na2\n---\na3");
    replies.set("bob", () => "b1\n---\nb2");
    await runtime.send({ roomId: "team", text: "@所有人 各说几句" });

    const stored = assistantTexts(runtime);
    expect(stored.filter((text) => text.startsWith("a"))).toEqual(["a1", "a2", "a3"]);
    expect(stored.filter((text) => text.startsWith("b"))).toEqual(["b1", "b2"]);
    // The browser was pushed the same sequence it will render after a refresh.
    expect(pushedAssistantTexts(events)).toEqual(stored);
  });

  it("puts an owner message that lands mid-turn before the reply that was still being written", async () => {
    const { runtime, events, members, replies } = orderHarness({ hang: "alice" });
    let aliceTurns = 0;
    replies.set("alice", () => {
      aliceTurns += 1;
      return aliceTurns === 1 ? "我在想办法" : "好，我去看日志";
    });
    replies.set("bob", () => "NO_REPLY");
    const first = runtime.send({ roomId: "team", text: "@Alice 想个办法" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's turn");
    const second = runtime.send({ roomId: "team", text: "顺便看看日志" });
    members.get("alice")?.release();
    await Promise.all([first, second]);

    // The line landed while she was thinking, so it sits above her reply; she reads it next turn.
    expect(texts(runtime)).toEqual(["@Alice 想个办法", "顺便看看日志", "我在想办法", "好，我去看日志"]);
    expect(pushedAssistantTexts(events)).toEqual(["我在想办法", "好，我去看日志"]);
    expect(members.get("alice")?.prompts[1]).toContain("[群聊消息 · 用户]\n顺便看看日志");
    // Bob reads everything in the order it happened, over one or two turns.
    const prompt = (members.get("bob")?.prompts ?? []).join("\n");
    const at = (needle: string): number => prompt.indexOf(needle);
    expect(at("[群聊消息 · 用户]\n@Alice 想个办法")).toBeGreaterThanOrEqual(0);
    expect(at("[群聊消息 · 用户]\n@Alice 想个办法")).toBeLessThan(at("[群聊消息 · 用户]\n顺便看看日志"));
    expect(at("[群聊消息 · 用户]\n顺便看看日志")).toBeLessThan(at("[群聊消息 · Alice]\n我在想办法"));
  });

  it("stamps the rows of one burst in posting order", async () => {
    const { runtime, replies } = orderHarness();
    replies.set("alice", () => "第一句\n---\n第二句\n---\n第三句");
    replies.set("bob", () => "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice 说三句" });

    // A renderer that only knows createdAt (the web app sorts by it) still has the order.
    const stamps = runtime.history("team").messages.map((message) => message.createdAt);
    expect(stamps).toEqual([...stamps].sort((left, right) => left - right));
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  it("stamps a session notice with the room clock, not the session's", async () => {
    const { runtime, replies, events } = orderHarness();
    replies.set("alice", () => "NOTICE:工具重复调用，已打断\n---\n答复");
    replies.set("bob", () => "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice 说一句" });

    expect(texts(runtime)).toEqual(["@Alice 说一句", "工具重复调用，已打断", "答复"]);
    const saved = runtime.history("team").messages.find((message) => message.text === "工具重复调用，已打断");
    const ended = events.find((event) => event.type === "message.end" && event.message.text === "工具重复调用，已打断");
    expect(ended?.type === "message.end" ? ended.message : undefined).toEqual(saved);
  });

  it("keeps the saved queue order across a restart", async () => {
    const first = orderHarness({ memberIds: ["bob", "cara"], adminId: "bob" });
    first.repo.insertMessage({
      id: "row-0",
      roomId: "team",
      authorBotId: "",
      role: "user",
      text: "@所有人 开会",
      createdAt: 900,
    });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "bob", speakAfter: { createdAt: 900, id: "row-0" } }],
      queue: ["cara"],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const dataDir = mkdtempSync(join(tmpdir(), "pibot-room-order-"));
    dirs.push(dataDir);
    const order: string[] = [];
    const restarted = createRoomRuntime({
      repo: first.repo,
      bots: {
        get(id: string): { id: string; name: string } {
          return { id, name: id };
        },
      },
      dataDir,
      broadcast: () => undefined,
      createMemberSession: (_roomId, botId) => {
        const member = new ScriptedMember(
          botId,
          (prompt) => {
            if (!prompt.includes("[群聊消息 · 用户]")) return "NO_REPLY";
            order.push(botId);
            return `${botId} 说`;
          },
          false,
        );
        return Promise.resolve<RoomMemberSession>(member);
      },
      now: () => 1000,
      newId: () => {
        const id = IDS[9 - Math.min(9, order.length)] ?? "row-x";
        return id;
      },
    });
    await restarted.restore();
    await restarted.waitForRounds();

    expect(order).toEqual(["bob", "cara"]);
    expect(restarted.history("team").messages.map((message) => message.text)).toEqual([
      "@所有人 开会",
      "bob 说",
      "cara 说",
    ]);
  });
});
