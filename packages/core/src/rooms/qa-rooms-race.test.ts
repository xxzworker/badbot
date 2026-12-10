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
import { RELAY_CAP_MULTIPLIER, RELAY_CAP_NOTICE, RESTART_INTERRUPTED_NOTE } from "./errors.js";
import {
  createRoomRuntime,
  type RoomMemberSession,
  type RoomPromptOptions,
  type RoomRuntime,
} from "./runtime.js";

/**
 * Group-chat concurrency and edge cases.
 *
 * One fake per bot, shaped like the shared session the server really hands to a room: a second
 * prompt queues behind the running one, `abort()` ends whatever is running no matter which room
 * asked for it, and a prompt that was already waiting still starts afterwards (`waitForPlace` in
 * session-runtime.ts is not abort-aware).
 */

const openDbs: DatabaseSync[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0).reverse()) closeQuietly(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NAMES = new Map([
  ["alice", "Alice"],
  ["bob", "Bob"],
  ["cara", "Cara"],
]);

/**
 * The bot's one shared session, faked with the semantics the server's session-runtime has: one
 * turn at a time, later prompts wait their place, and a room's stop only ends that room's turn —
 * a turn still waiting is dropped before it calls the model instead of being aborted.
 */
class Member {
  readonly prompts: string[] = [];
  disposed = false;
  /** Abort calls the session saw (one per stopped room). */
  aborts = 0;
  /** Turns that really started (a queued prompt counts once it gets the session). */
  turnsStarted = 0;
  /** Turns an abort ended before the member could speak. */
  interrupted = 0;
  /**
   * Replies by prompt; default "ok". Every new line wakes every member, so the member answers only
   * when there is something for it (the owner wrote, someone @-named it, a note rode along) and
   * otherwise ends in NO_REPLY, like a model with nothing to add.
   */
  answer: (prompt: string) => string = () => "ok";
  /** The next N turns hang until abort() or release(), like a model thinking for a while. */
  hangTurns = 0;

  private readonly listeners = new Set<(event: ServerEvent) => void>();
  private releaseTurn: (() => void) | undefined;
  private lock: Promise<void> = Promise.resolve();
  private abortStamp = 0;
  /** The room whose turn the session is running right now (see session-runtime's enterRoomTurn). */
  private runningRoom: string | undefined;
  /** Rooms whose waiting turn the owner stopped: they return without a model call. */
  private readonly stopped = new Set<string>();

  constructor(readonly botId: string) {}

  async prompt(roomId: string, text: string, _options?: RoomPromptOptions): Promise<void> {
    this.prompts.push(text);
    const queuedAt = this.abortStamp;
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      // The shared session runs one turn at a time; the rest wait their turn.
      await previous;
      // Stopped while it waited: it never reaches the model (session-runtime returns here too).
      if (this.stopped.delete(roomId)) return;
      this.turnsStarted += 1;
      this.runningRoom = roomId;
      if (this.hangTurns > 0) {
        this.hangTurns -= 1;
        await new Promise<void>((resolve) => {
          this.releaseTurn = resolve;
        });
      } else {
        await Promise.resolve();
      }
      if (this.abortStamp !== queuedAt) {
        this.interrupted += 1;
        return;
      }
      this.say(text);
    } finally {
      this.runningRoom = undefined;
      this.releaseTurn = undefined;
      release();
    }
  }

  /** Only the room that is really running may be interrupted; the rest are stopped in place. */
  async abort(roomId: string): Promise<void> {
    this.aborts += 1;
    if (this.runningRoom !== roomId) {
      this.stopped.add(roomId);
      return;
    }
    this.abortStamp += 1;
    this.releaseTurn?.();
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

  release(): void {
    const release = this.releaseTurn;
    this.releaseTurn = undefined;
    release?.();
  }

  /** One assistant bubble of the running turn; "\n---\n" splits it into several. */
  say(text: string): void {
    const roomId = this.runningRoom;
    const body = this.hasSomethingToAnswer(text) ? this.answer(text) : "NO_REPLY";
    const parts = body === "" || body === "NO_REPLY" ? [] : body.split("\n---\n");
    for (const [index, text] of parts.entries()) {
      const id = `${this.botId}-${String(this.prompts.length)}-${String(index)}`;
      const message: ChatMessage = {
        id,
        botId: this.botId,
        role: "assistant",
        text,
        createdAt: 1,
        ...(roomId !== undefined ? { roomId } : {}),
      };
      this.emit({ type: "message.start", message });
      this.emit({
        type: "message.end",
        botId: this.botId,
        ...(roomId !== undefined ? { roomId } : {}),
        messageId: id,
        message,
      });
    }
  }

  emit(event: ServerEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private hasSomethingToAnswer(prompt: string): boolean {
    return (
      prompt.includes("[群聊消息 · 用户]") ||
      prompt.includes(`@${NAMES.get(this.botId) ?? this.botId}`) ||
      prompt.includes(RESTART_INTERRUPTED_NOTE) ||
      prompt.includes("[WAKEUP]") ||
      prompt.includes("[JOB:")
    );
  }
}

/**
 * What one room sees of the shared session: the same member, bound to its room. Mirrors the
 * server's createMemberSession, whose closure knows the room and filters the session events.
 */
function roomSession(member: Member, roomId: string): RoomMemberSession {
  return {
    botId: member.botId,
    prompt: (text, options) => member.prompt(roomId, text, options),
    abort: () => member.abort(roomId),
    subscribe: (listener) =>
      member.subscribe((event) => {
        // A room only sees the events of its own turn, like the server's room-filtered view.
        if ("roomId" in event && event.roomId !== roomId) return;
        listener(event);
      }),
    dispose: () => member.dispose(),
  };
}

interface Harness {
  runtime: RoomRuntime;
  repo: RoomsRepo;
  events: ServerEvent[];
  members: Map<string, Member>;
}

interface HarnessOptions {
  memberIds?: string[];
  adminId?: string;
  /** Members to arm before their first turn (they are created lazily otherwise). */
  arm?: Record<string, (member: Member) => void>;
}

function newHarness(repo: RoomsRepo, options: HarnessOptions = {}): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-qa-rooms-"));
  dirs.push(dataDir);
  const events: ServerEvent[] = [];
  const members = new Map<string, Member>();
  let seq = 0;
  // Armed up front, so the very first turn already has the script the test wants.
  for (const [botId, arm] of Object.entries(options.arm ?? {})) {
    const member = new Member(botId);
    arm(member);
    members.set(botId, member);
  }
  const runtime = createRoomRuntime({
    repo,
    bots: {
      get(id: string): { id: string; name: string } | undefined {
        const name = NAMES.get(id);
        return name === undefined ? undefined : { id, name };
      },
    },
    dataDir,
    broadcast: (event) => {
      events.push(event);
    },
    createMemberSession: (roomId, botId) => {
      const existing = members.get(botId);
      if (existing !== undefined) return Promise.resolve(roomSession(existing, roomId));
      const member = new Member(botId);
      members.set(botId, member);
      return Promise.resolve(roomSession(member, roomId));
    },
    now: () => {
      seq += 1;
      return 1000 + seq;
    },
    newId: () => {
      seq += 1;
      return `row-${String(seq)}`;
    },
  });
  // A restart reuses the same database, so the room is already there.
  if (repo.get("team") === undefined) {
    runtime.create({
      id: "team",
      name: "协作",
      memberIds: options.memberIds ?? ["alice", "bob"],
      adminId: options.adminId ?? "alice",
      topic: "修 bug",
    });
  }
  return { runtime, repo, events, members };
}

function harness(options: HarnessOptions = {}): Harness {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return newHarness(new RoomsRepo(db), options);
}

function newDb(): RoomsRepo {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  return new RoomsRepo(db);
}

function texts(runtime: RoomRuntime, roomId = "team"): string[] {
  return runtime.history(roomId).messages.map((message) => message.text);
}

function assistantTexts(runtime: RoomRuntime, roomId = "team"): string[] {
  return runtime
    .history(roomId)
    .messages.filter((message) => message.role === "assistant")
    .map((message) => message.text);
}

function systemTexts(runtime: RoomRuntime, roomId = "team"): string[] {
  return runtime
    .history(roomId)
    .messages.filter((message) => message.role === "system")
    .map((message) => message.text);
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 3000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("qa-rooms-race: a member's reply cut short", () => {
  it("deleting the room mid-reply stops the turn and leaves no state behind", async () => {
    const h = harness({
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await h.runtime.post({ roomId: "team", text: "@Alice 说点什么" });
    await waitUntil(() => (h.members.get("alice")?.turnsStarted ?? 0) === 1, "alice's turn");
    expect(h.runtime.view("team")?.speakingBotIds).toEqual(["alice"]);
    expect(h.repo.getRuntimeState("team")).toMatchObject({ speakers: [{ botId: "alice" }] });

    await h.runtime.delete("team");

    expect(h.members.get("alice")?.aborts).toBe(1);
    expect(h.members.get("alice")?.interrupted).toBe(1);
    expect(h.runtime.view("team")).toBeUndefined();
    expect(h.runtime.listViews()).toEqual([]);
    expect(h.repo.listRuntimeStates()).toEqual([]);
    expect(h.events.some((event) => event.type === "room.removed" && event.roomId === "team")).toBe(true);
    // The interrupted turn posted nothing, before or after the delete.
    expect(
      h.events.filter(
        (event) =>
          event.type === "message.end" &&
          event.message.role === "assistant" &&
          event.message.roomId === "team",
      ),
    ).toEqual([]);
  });

  it("removing the member mid-reply stops its turn and the room keeps working", async () => {
    const h = harness({
      memberIds: ["alice", "bob", "cara"],
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = (prompt) => (prompt.includes("继续") ? "bob 接着聊" : "NO_REPLY");
        },
        cara: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await h.runtime.post({ roomId: "team", text: "@Alice 你先说" });
    await waitUntil(() => (h.members.get("alice")?.turnsStarted ?? 0) === 1, "alice's turn");
    expect(h.runtime.view("team")?.speakingBotIds).toEqual(["alice"]);

    h.runtime.update("team", { memberIds: ["bob", "cara"], adminId: "bob" });
    await waitUntil(() => h.runtime.view("team")?.speakingBotIds.length === 0, "the turn to stop");

    expect(h.members.get("alice")?.aborts).toBe(1);
    expect(h.members.get("alice")?.disposed).toBe(true);
    expect(h.runtime.view("team")?.memberIds).toEqual(["bob", "cara"]);
    expect(h.runtime.view("team")?.queue).toEqual([]);
    expect(assistantTexts(h.runtime)).toEqual([]);

    await h.runtime.send({ roomId: "team", text: "@Bob 继续" });
    expect(assistantTexts(h.runtime)).toEqual(["bob 接着聊"]);
  });

  it("deleting the assistant mid-reply stops its turn and leaves the room consistent", async () => {
    const h = harness({
      memberIds: ["alice", "bob", "cara"],
      adminId: "bob",
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
        cara: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await h.runtime.post({ roomId: "team", text: "@Alice 你来" });
    await waitUntil(() => (h.members.get("alice")?.turnsStarted ?? 0) === 1, "alice's turn");
    expect(h.runtime.view("team")?.speakingBotIds).toEqual(["alice"]);

    await h.runtime.removeBot("alice");

    expect(h.members.get("alice")?.aborts).toBe(1);
    expect(h.members.get("alice")?.disposed).toBe(true);
    expect(h.runtime.view("team")?.memberIds).toEqual(["bob", "cara"]);
    expect(h.runtime.view("team")?.speakingBotIds).toEqual([]);
    expect(h.runtime.view("team")?.queue).toEqual([]);
    expect(assistantTexts(h.runtime)).toEqual([]);
  });

  it("keeps talking in a room left with one member", async () => {
    const h = harness({
      memberIds: ["alice", "bob"],
      arm: {
        cara: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await h.runtime.removeBot("alice");
    expect(h.runtime.view("team")?.memberIds).toEqual(["bob"]);
    // One member is the owner and that one assistant: the room still answers.
    await h.runtime.send({ roomId: "team", text: "@Bob 还在吗" });
    expect(assistantTexts(h.runtime)).toEqual(["ok"]);
    // message_room from that assistant works in a one-member room too.
    h.runtime.postFromBot("team", "bob", "我在这里");
    expect(assistantTexts(h.runtime)).toEqual(["ok", "我在这里"]);

    h.runtime.create({ id: "temp", name: "另一个群", memberIds: ["bob", "cara"], adminId: "bob" });
    h.runtime.update("team", { memberIds: ["bob", "cara"], adminId: "bob" });
    await h.runtime.send({ roomId: "team", text: "@Bob 现在呢" });
    expect(assistantTexts(h.runtime)).toEqual(["ok", "我在这里", "ok"]);
  });

  it("the owner's stop ends the turn and the next message still works", async () => {
    const h = harness({
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
          member.answer = () => "停了以后还能说";
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await h.runtime.post({ roomId: "team", text: "@Alice 开始" });
    await waitUntil(() => (h.members.get("alice")?.turnsStarted ?? 0) === 1, "alice's turn");

    await h.runtime.abort("team");

    expect(h.members.get("alice")?.aborts).toBe(1);
    expect(h.members.get("alice")?.interrupted).toBe(1);
    expect(h.runtime.view("team")?.speakingBotIds).toEqual([]);
    expect(h.runtime.view("team")?.queue).toEqual([]);
    expect(h.repo.getRuntimeState("team")).toBeUndefined();
    expect(assistantTexts(h.runtime)).toEqual([]);

    await h.runtime.send({ roomId: "team", text: "@Alice 再说一次" });
    expect(assistantTexts(h.runtime)).toEqual(["停了以后还能说"]);
  });
});

describe("qa-rooms-race: relaying between members", () => {
  it("members that keep @-ing each other stop at the cap and say so once", async () => {
    const h = harness({
      memberIds: ["alice", "bob", "cara"],
      arm: {
        alice: (member) => {
          member.answer = () => "看 @Bob";
        },
        bob: (member) => {
          member.answer = () => "看 @Alice";
        },
      },
    });
    await h.runtime.send({ roomId: "team", text: "@Alice 你们两个聊" });

    const view = h.runtime.view("team");
    expect(view?.paused).toBe(true);
    expect(view?.queue).toEqual([]);
    expect(view?.speakingBotIds).toEqual([]);
    // Every post wakes the others and spends the budget; the post that finds it spent pauses the
    // room, and turns already running may still add their own line.
    const budget = RELAY_CAP_MULTIPLIER * 3;
    expect(assistantTexts(h.runtime).length).toBeGreaterThan(budget);
    expect(assistantTexts(h.runtime).length).toBeLessThanOrEqual(budget + 3);
    // Told once, in the transcript, not once per turn.
    expect(systemTexts(h.runtime).filter((text) => text === RELAY_CAP_NOTICE)).toEqual([RELAY_CAP_NOTICE]);
    expect(h.repo.getRuntimeState("team")?.paused).toBe(true);
  });

  it("posts that name two members cannot spend past the cap", async () => {
    const answer = (): string => "@Bob @Cara 你们看";
    const h = harness({
      memberIds: ["alice", "bob", "cara"],
      arm: {
        alice: (member) => {
          member.answer = answer;
        },
        bob: (member) => {
          member.answer = answer;
        },
        cara: (member) => {
          member.answer = answer;
        },
      },
    });
    await h.runtime.send({ roomId: "team", text: "@Alice 一起说" });

    // The budget, never much more: the post that finds it spent pauses the room.
    const budget = RELAY_CAP_MULTIPLIER * 3;
    expect(assistantTexts(h.runtime).length).toBeGreaterThan(budget);
    expect(assistantTexts(h.runtime).length).toBeLessThanOrEqual(budget + 3);
    expect(h.runtime.view("team")?.paused).toBe(true);
    expect(h.runtime.view("team")?.queue).toEqual([]);
    expect(systemTexts(h.runtime).filter((text) => text === RELAY_CAP_NOTICE)).toHaveLength(1);
  });

  it("a paused room wakes up again on the owner's next message", async () => {
    const h = harness({
      arm: {
        alice: (member) => {
          member.answer = () => "看 @Bob";
        },
        bob: (member) => {
          member.answer = () => "看 @Alice";
        },
      },
    });
    await h.runtime.send({ roomId: "team", text: "@Alice 你们两个聊" });
    expect(h.runtime.view("team")?.paused).toBe(true);

    const alice = h.members.get("alice");
    const bob = h.members.get("bob");
    if (alice !== undefined) alice.answer = () => "重启了";
    if (bob !== undefined) bob.answer = () => "NO_REPLY";
    await h.runtime.send({ roomId: "team", text: "@Alice 继续" });

    expect(h.runtime.view("team")?.paused).toBe(false);
    expect(assistantTexts(h.runtime).at(-1)).toBe("重启了");
  });
});

describe("qa-rooms-race: three messages in a row", () => {
  it("keeps the order and gives each member the rows it has not read yet", async () => {
    const h = harness({
      arm: {
        alice: (member) => {
          member.answer = () => "alice 回答";
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = () => "bob 回答";
        },
      },
    });
    await h.runtime.post({ roomId: "team", text: "讨论一下发布" });
    await waitUntil(() => (h.members.get("alice")?.turnsStarted ?? 0) === 1, "alice's turn");
    // While Alice is still thinking the owner narrows it down, twice. Nothing is pushed into her
    // running turn: she reads the later rows in the turn that follows.
    await h.runtime.post({ roomId: "team", text: "@Alice 先说" });
    await h.runtime.post({ roomId: "team", text: "@Bob 你接着说" });
    expect(h.members.get("alice")?.prompts).toHaveLength(1);
    h.members.get("alice")?.release();
    await h.runtime.waitForRounds();

    // The owner's rows land in the order they were sent.
    const owner = h.runtime.history("team").messages.filter((message) => message.role === "user");
    expect(owner.map((message) => message.text)).toEqual(["讨论一下发布", "@Alice 先说", "@Bob 你接着说"]);
    // Each member is shown every owner row exactly once, oldest first, across its turns.
    for (const id of ["alice", "bob"]) {
      const read = (h.members.get(id)?.prompts ?? []).join("\n");
      const at = (needle: string): number => read.indexOf(needle);
      const count = (needle: string): number => read.split(needle).length - 1;
      for (const row of owner) expect(count(`[群聊消息 · 用户]\n${row.text}`)).toBe(1);
      expect(at("[群聊消息 · 用户]\n讨论一下发布")).toBeLessThan(at("[群聊消息 · 用户]\n@Alice 先说"));
      expect(at("[群聊消息 · 用户]\n@Alice 先说")).toBeLessThan(at("[群聊消息 · 用户]\n@Bob 你接着说"));
    }
  });

  // A later message never cancels the turn an earlier one started: it waits its turn behind it.
  it("keeps the turn the earlier message started when a later one names someone else", async () => {
    const h = harness({
      arm: {
        alice: (member) => {
          let turn = 0;
          member.answer = () => {
            turn += 1;
            return `alice 回答 ${String(turn)}`;
          };
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = () => "bob 回答";
        },
      },
    });
    await h.runtime.post({ roomId: "team", text: "两个人都说说" });
    await waitUntil(() => (h.members.get("alice")?.turnsStarted ?? 0) === 1, "alice's turn");
    // The second message addresses Alice only, while she is still talking: she is queued behind
    // her own turn instead of that turn being replaced.
    await h.runtime.post({ roomId: "team", text: "@Alice 你先讲重点" });
    expect(h.runtime.view("team")?.queue).toContain("alice");
    h.members.get("alice")?.release();
    await h.runtime.waitForRounds();

    const spoken = assistantTexts(h.runtime);
    expect(spoken.filter((text) => text.startsWith("alice"))).toEqual(["alice 回答 1", "alice 回答 2"]);
    expect(spoken).toContain("bob 回答");
  });
});

describe("qa-rooms-race: restart with a reply half written", () => {
  it("does not let the interrupted speaker talk twice when it already spoke", async () => {
    const first = harness();
    first.repo.insertMessage({ id: "u1", roomId: "team", authorBotId: "", role: "user", text: "@Alice 开始", createdAt: 1 });
    first.repo.insertMessage({
      id: "a1",
      roomId: "team",
      authorBotId: "alice",
      role: "assistant",
      text: "我先说了 @Bob 你接",
      createdAt: 2,
    });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice", speakAfter: { createdAt: 1, id: "u1" } }],
      queue: [],
      paused: false,
      relayUsed: 1,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = newHarness(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();

    // Alice already answered, so she is not asked again; she only hears Bob's answer afterwards.
    expect((second.members.get("alice")?.prompts ?? []).every((prompt) => !prompt.includes("@Alice 开始"))).toBe(true);
    expect(second.members.get("bob")?.prompts).toHaveLength(1);
    expect(texts(second.runtime).slice(0, 3)).toEqual(["@Alice 开始", "我先说了 @Bob 你接", "ok"]);
    expect(second.repo.getRuntimeState("team")).toBeUndefined();
  });

  it("re-runs a speaker that died before it posted anything", async () => {
    const first = harness();
    first.repo.insertMessage({ id: "u1", roomId: "team", authorBotId: "", role: "user", text: "@Alice 看一眼", createdAt: 1 });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice", speakAfter: { createdAt: 1, id: "u1" } }],
      queue: [],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = newHarness(first.repo, {
      arm: {
        alice: (member) => {
          member.answer = () => "回来了";
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await second.runtime.restore();
    await second.runtime.waitForRounds();

    expect(second.members.get("alice")?.prompts).toHaveLength(1);
    expect(assistantTexts(second.runtime)).toEqual(["回来了"]);
  });

  // A turn that died inside a tool has tool steps but no words: after the restart the member
  // still owes the room its answer, and is told where it stopped so it does not repeat itself.
  it("asks the member that died mid-tool for its answer after the restart", async () => {
    const first = harness();
    first.repo.insertMessage({ id: "u1", roomId: "team", authorBotId: "", role: "user", text: "@Alice 跑个命令", createdAt: 1 });
    // The empty row a tool step hangs under, written before the crash.
    first.repo.insertMessage({ id: "a-tool", roomId: "team", authorBotId: "alice", role: "assistant", text: "", createdAt: 2 });
    first.repo.upsertTool("team", {
      id: "tool-1",
      botId: "alice",
      messageId: "a-tool",
      name: "bash",
      class: "activity",
      summary: "bash: ls",
      status: "running",
      startedAt: 2,
    });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice", speakAfter: { createdAt: 1, id: "u1" } }],
      queue: [],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = newHarness(first.repo, {
      arm: {
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await second.runtime.restore();
    await second.runtime.waitForRounds();

    expect(second.members.get("alice")?.prompts).toHaveLength(1);
    // The resumed turn is told where it stopped, so no side effect runs twice.
    expect(second.members.get("alice")?.prompts[0]).toContain(RESTART_INTERRUPTED_NOTE);
    const answered = assistantTexts(second.runtime).filter((text) => text !== "");
    expect(answered).toHaveLength(1);
    expect(second.runtime.history("team").tools.map((tool) => tool.id)).toEqual(["tool-1"]);
    expect(second.runtime.history("team").tools[0]).toMatchObject({ status: "cancelled", endedAt: expect.any(Number) });
    expect(second.repo.getRuntimeState("team")).toBeUndefined();
  });

  // The server stops the room runtime before it disposes the sessions. The turn that shutdown
  // cuts off must not be asked for its answer, show an error row, or leave the saved state: the
  // next start resumes it with the restart note.
  it("keeps a turn the shutdown cut off in the saved state and resumes it on the next start", async () => {
    const first = harness({
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await first.runtime.post({ roomId: "team", text: "@Alice 跑个命令" });
    const alice = first.members.get("alice");
    await waitUntil(() => (alice?.turnsStarted ?? 0) === 1, "alice's turn");
    // The turn is inside a tool when the process is asked to stop.
    alice?.emit({
      type: "tool.update",
      tool: {
        id: "tool-1",
        botId: "alice",
        messageId: "a-tool",
        name: "bash",
        class: "activity",
        summary: "bash: sleep 45",
        status: "running",
        startedAt: 2,
      },
    });
    first.runtime.stop();
    // disposeAll() ends the session's running turn.
    await alice?.abort("team");
    await first.runtime.waitForRounds();
    await waitUntil(() => (alice?.interrupted ?? 0) === 1, "the cut-off turn to end");

    expect(alice?.prompts).toHaveLength(1);
    expect(systemTexts(first.runtime)).toEqual([]);
    expect(first.repo.getRuntimeState("team")?.speakers.map((speaker) => speaker.botId)).toEqual(["alice"]);
    await first.runtime.dispose();

    const second = newHarness(first.repo, {
      arm: {
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    await second.runtime.restore();
    await second.runtime.waitForRounds();

    expect(second.members.get("alice")?.prompts).toHaveLength(1);
    expect(second.members.get("alice")?.prompts[0]).toContain(RESTART_INTERRUPTED_NOTE);
    expect(assistantTexts(second.runtime).filter((text) => text !== "")).toEqual(["ok"]);
    expect(second.repo.getRuntimeState("team")).toBeUndefined();
  });

  it("resumes the round without making startup wait for it", async () => {
    const first = harness();
    first.repo.insertMessage({ id: "u1", roomId: "team", authorBotId: "", role: "user", text: "@Alice 开始", createdAt: 1 });
    first.repo.setRuntimeState("team", {
      speakers: [],
      queue: ["alice"],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = newHarness(first.repo, {
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    let restored = false;
    const restoring = second.runtime.restore().then(() => {
      restored = true;
    });
    await waitUntil(() => (second.members.get("alice")?.turnsStarted ?? 0) === 1, "the resumed turn");
    // A resumed reply can take minutes: restore() hands it to the background drain and returns,
    // so startup.ts can bring up HTTP/WS (and broadcast the reply) instead of waiting for it.
    await restoring;
    expect(restored).toBe(true);
    expect(second.runtime.view("team")?.speakingBotIds).toEqual(["alice"]);
    second.members.get("alice")?.release();
    await second.runtime.waitForRounds();
    expect(second.runtime.view("team")?.speakingBotIds).toEqual([]);
    expect(assistantTexts(second.runtime)).toEqual(["ok"]);
  });

  it("drops saved state of a room that no longer exists", async () => {
    const first = harness();
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice" }],
      queue: ["bob"],
      paused: false,
      relayUsed: 2,
      round: 3,
      followUps: { bob: ["[WAKEUP] 提醒"] },
    });
    await first.runtime.dispose();
    first.repo.delete("team");

    const second = newHarness(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();

    expect(second.members.size).toBe(0);
    expect(first.repo.listRuntimeStates()).toEqual([]);
  });
});

describe("qa-rooms-race: one bot in two rooms", () => {
  // The room the owner stopped is the only one that stops: the shared session keeps running the
  // other room's turn, and the stopped room's queued turn never reaches the model.
  it("stops only the room the owner stopped", async () => {
    const h = newHarness(newDb(), {
      arm: {
        alice: (member) => {
          member.hangTurns = 1;
          member.answer = () => "team 这边说完了";
        },
        bob: (member) => {
          member.answer = () => "NO_REPLY";
        },
      },
    });
    h.runtime.create({ id: "lab", name: "实验室", memberIds: ["alice", "bob"], adminId: "bob" });
    const alice = h.members.get("alice");
    if (alice === undefined) throw new Error("alice missing");

    await h.runtime.post({ roomId: "team", text: "@Alice 咱们讨论" });
    await waitUntil(() => alice.turnsStarted === 1, "alice's turn in team");
    // The same shared session is asked for the other room's turn; it waits behind the first.
    await h.runtime.post({ roomId: "lab", text: "@Alice 另一件事" });
    await waitUntil(() => alice.prompts.length === 2, "lab's prompt to queue up");
    expect(alice.turnsStarted).toBe(1);

    // The owner stops the room Alice has not started speaking in yet.
    await h.runtime.abort("lab");
    // The team turn was not aborted: it is still thinking, and finishes when the model does.
    expect(alice.aborts).toBe(1);
    alice.release();
    await waitUntil(() => h.runtime.view("team")?.speakingBotIds.length === 0, "team to settle");
    await waitUntil(() => h.runtime.view("lab")?.speakingBotIds.length === 0, "lab to settle");

    // The room was told to stop, but the turn that kept running belonged to the other room.
    expect(assistantTexts(h.runtime, "team")).toEqual(["team 这边说完了"]);
    expect(assistantTexts(h.runtime, "lab")).toEqual([]);
    // A stopped room does not run the turn it was still waiting for.
    expect(alice.interrupted).toBe(0);
    expect(alice.turnsStarted).toBe(1);
  });
});
