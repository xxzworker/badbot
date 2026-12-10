import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CreateRoomRequest, ServerEvent, UpdateRoomRequest } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import { RoomsRepo } from "../store/rooms-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { createCreateRoomTool, createUpdateRoomTool } from "../tools/room-admin.js";
import {
  RELAY_CAP_MULTIPLIER,
  RELAY_CAP_NOTICE,
  RELAY_LAST_TURN_NOTE,
  RESTART_INTERRUPTED_NOTE,
  ROOM_REPLY_NUDGE,
} from "./errors.js";
import {
  createRoomRuntime,
  type RoomMemberSession,
  type RoomPromptOptions,
  type RoomRuntime,
  type RoomRuntimeOptions,
} from "./runtime.js";
import { enterRoomTurn } from "./turn-context.js";
import { JobsRepo } from "../store/jobs-repo.js";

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

class ScriptedMember implements RoomMemberSession {
  readonly prompts: string[] = [];
  readonly promptOptions: Array<RoomPromptOptions | undefined> = [];
  disposed = false;
  aborted = false;
  private readonly listeners = new Set<(event: ServerEvent) => void>();
  private hangWait: (() => void) | undefined;
  private hangRemaining: number;

  constructor(
    readonly botId: string,
    private readonly script: (prompt: string) => string,
    hang: boolean,
  ) {
    this.hangRemaining = hang ? 1 : 0;
  }

  async prompt(text: string, options?: RoomPromptOptions): Promise<void> {
    this.aborted = false;
    this.prompts.push(text);
    this.promptOptions.push(options);
    if (this.hangRemaining > 0) {
      this.hangRemaining -= 1;
      await new Promise<void>((resolve) => {
        this.hangWait = resolve;
      });
      if (this.aborted) return;
    }
    // "\n---\n" splits a reply into several assistant messages (text next to tool calls).
    // A part ending with "\n<!--tool-->" emits a tool.update for that message so the draft is dropped.
    // "\n<!--image-->" does the same and then re-emits message.end with an image attachment, as
    // events.ts does when a tool result carries one.
    const parts = this.script(text).split("\n---\n");
    parts.forEach((reply, index) => {
      const toolMarker = "\n<!--tool-->";
      const imageMarker = "\n<!--image-->";
      const withImage = reply.endsWith(imageMarker);
      const withTool = withImage || reply.endsWith(toolMarker);
      const body = withImage
        ? reply.slice(0, -imageMarker.length)
        : withTool
          ? reply.slice(0, -toolMarker.length)
          : reply;
      const id = `${this.botId}-${String(this.prompts.length)}${index === 0 ? "" : `-${String(index)}`}`;
      const message = {
        id,
        botId: this.botId,
        role: "assistant" as const,
        text: body,
        createdAt: 1,
      };
      this.emit({ type: "message.start", message });
      this.emit({ type: "message.delta", botId: this.botId, messageId: id, textDelta: body });
      this.emit({ type: "message.end", botId: this.botId, messageId: id, message });
      if (withTool) {
        this.emit({
          type: "tool.update",
          tool: {
            id: `${id}-tool`,
            botId: this.botId,
            messageId: id,
            name: "bash",
            class: "activity",
            summary: "bash",
            status: "ok",
            startedAt: 1,
          },
        });
      }
      if (withImage) {
        this.emit({
          type: "message.end",
          botId: this.botId,
          messageId: id,
          message: {
            ...message,
            attachments: [{ kind: "image" as const, url: "/media/pic.png", name: "pic.png" }],
          },
        });
      }
    });
  }

  async abort(): Promise<void> {
    this.aborted = true;
    const wait = this.hangWait;
    this.hangWait = undefined;
    wait?.();
  }

  release(): void {
    const wait = this.hangWait;
    this.hangWait = undefined;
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

  /** Emit an event the script does not produce (a model fallback, say). */
  emitRaw(event: ServerEvent): void {
    this.emit(event);
  }

  private emit(event: ServerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface Harness {
  runtime: RoomRuntime;
  repo: RoomsRepo;
  jobs: JobsRepo;
  events: ServerEvent[];
  members: Map<string, ScriptedMember>;
  replies: Map<string, string | ((prompt: string) => string)>;
}

/**
 * Does this prompt give a member something to answer? Every new message wakes everyone, so a
 * scripted member speaks only when the owner wrote, someone @-named it, or a runtime note rode
 * along; any other wake-up ends in NO_REPLY, like a model with nothing to add.
 */
function hasSomethingToAnswer(prompt: string, name: string): boolean {
  return (
    prompt.includes("[群聊消息 · 用户]") ||
    prompt.includes(`@${name}`) ||
    prompt.includes("[WAKEUP]") ||
    prompt.includes("[JOB:") ||
    prompt.includes(ROOM_REPLY_NUDGE) ||
    prompt.includes(RESTART_INTERRUPTED_NOTE)
  );
}

const NAMES: Record<string, string> = { alice: "Alice", bob: "Bob", cara: "Cara" };

function harness(options: {
  hang?: string;
  memberSignature?: (botId: string) => string;
} = {}): Harness {
  const db = openDb(":memory:");
  migrate(db);
  openDbs.push(db);
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-rooms-"));
  dirs.push(dataDir);
  const repo = new RoomsRepo(db);
  const jobs = new JobsRepo(db);
  const events: ServerEvent[] = [];
  const members = new Map<string, ScriptedMember>();
  const replies = new Map<string, string | ((prompt: string) => string)>([
    ["alice", "ok"],
    ["bob", "NO_REPLY"],
    ["cara", "NO_REPLY"],
  ]);
  const bots = {
    get(id: string): { id: string; name: string } | undefined {
      if (id === "alice") return { id: "alice", name: "Alice" };
      if (id === "bob") return { id: "bob", name: "Bob" };
      if (id === "cara") return { id: "cara", name: "Cara" };
      return undefined;
    },
  };
  let seq = 0;
  let now = 100;
  const runtime = createRoomRuntime({
    repo,
    jobs,
    bots,
    dataDir,
    broadcast: (event) => {
      events.push(event);
    },
    createMemberSession: async (_roomId, botId) => {
      const existing = members.get(botId);
      if (existing !== undefined) return existing;
      const member = new ScriptedMember(
        botId,
        (prompt) => {
          if (!hasSomethingToAnswer(prompt, NAMES[botId] ?? botId)) return "NO_REPLY";
          const reply = replies.get(botId) ?? "ok";
          return typeof reply === "function" ? reply(prompt) : reply;
        },
        options.hang === botId,
      );
      members.set(botId, member);
      return member;
    },
    ...(options.memberSignature !== undefined ? { memberSignature: options.memberSignature } : {}),
    now: () => {
      now += 1;
      return now;
    },
    newId: () => {
      seq += 1;
      return `id-${String(seq)}`;
    },
  });
  runtime.create({
    id: "team",
    name: "协作",
    memberIds: ["alice", "bob"],
    adminId: "alice",
    topic: "修 bug",
  });
  return { runtime, repo, jobs, events, members, replies };
}

function restartOn(
  repo: RoomsRepo,
  options: {
    createMemberSession?: RoomRuntimeOptions["createMemberSession"];
    jobs?: JobsRepo;
  } = {},
): { runtime: RoomRuntime; members: Map<string, ScriptedMember>; events: ServerEvent[] } {
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-rooms-"));
  dirs.push(dataDir);
  const events: ServerEvent[] = [];
  const members = new Map<string, ScriptedMember>();
  let seq = 0;
  let now = 200;
  const runtime = createRoomRuntime({
    repo,
    ...(options.jobs !== undefined ? { jobs: options.jobs } : {}),
    bots: {
      get(id: string): { id: string; name: string } | undefined {
        if (id === "alice") return { id: "alice", name: "Alice" };
        if (id === "bob") return { id: "bob", name: "Bob" };
        return undefined;
      },
    },
    dataDir,
    broadcast: (event) => {
      events.push(event);
    },
    createMemberSession:
      options.createMemberSession ??
      (async (_roomId, botId) => {
        const existing = members.get(botId);
        if (existing !== undefined) return existing;
        const member = new ScriptedMember(
          botId,
          (prompt) => (hasSomethingToAnswer(prompt, NAMES[botId] ?? botId) ? "ok" : "NO_REPLY"),
          false,
        );
        members.set(botId, member);
        return member;
      }),
    now: () => {
      now += 1;
      return now;
    },
    newId: () => {
      seq += 1;
      return `rst-${String(seq)}`;
    },
  });
  return { runtime, members, events };
}

function assistantTexts(runtime: RoomRuntime): string[] {
  return runtime
    .history("team")
    .messages.filter((message) => message.role === "assistant")
    .map((message) => message.text);
}

function systemTexts(runtime: RoomRuntime): string[] {
  return runtime
    .history("team")
    .messages.filter((message) => message.role === "system")
    .map((message) => message.text);
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("RoomRuntime", () => {
  it("keeps the owner's client identity in room history after the live echo", async () => {
    const { runtime } = harness({});
    await runtime.send({ roomId: "team", text: "你好", clientId: "client-1" });
    expect(runtime.history("team").messages.find((message) => message.role === "user")?.clientId).toBe("client-1");
  });

  it("gives every member a turn for an owner message, whoever it names", async () => {
    const { runtime, members, replies } = harness();
    replies.set("alice", "admin here");
    replies.set("bob", "bob here");
    await runtime.send({ roomId: "team", text: "请 @Bob 看一下" });
    expect(assistantTexts(runtime)).toEqual(["admin here", "bob here"]);
    expect(members.get("alice")?.prompts[0]).toContain("[群聊消息 · 用户]\n请 @Bob 看一下");
    expect(members.get("bob")?.prompts[0]).toContain("[群聊消息 · 用户]\n请 @Bob 看一下");
    expect(runtime.view("team")?.queue).toEqual([]);
  });

  it("starts every member's turn at once, without waiting for a slow one", async () => {
    const { runtime, members, replies } = harness({ hang: "alice" });
    replies.set("alice", "测试跑完了");
    replies.set("bob", "我先看文档");
    const sent = runtime.send({ roomId: "team", text: "@Alice 跑全量测试 @Bob 看文档" });
    await waitUntil(() => assistantTexts(runtime).includes("我先看文档"), "bob's reply");
    expect(runtime.view("team")?.speakingBotIds).toEqual(["alice"]);
    members.get("alice")?.release();
    await sent;
    expect(assistantTexts(runtime)).toEqual(["我先看文档", "测试跑完了"]);
    expect(runtime.view("team")?.speakingBotIds).toEqual([]);
  });

  it("holds a message that lands mid-turn for the member's next turn", async () => {
    const { runtime, members, replies } = harness({ hang: "alice" });
    replies.set("alice", (prompt) => (prompt.includes("改成蓝色") ? "第二轮" : "好的，蓝色"));
    const first = runtime.send({ roomId: "team", text: "@Alice 做个按钮" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's turn");
    const image = { kind: "image" as const, url: "/api/v1/media/b.png" };
    const second = runtime.send({ roomId: "team", text: "改成蓝色", attachments: [image] });
    await waitUntil(() => runtime.view("team")?.queue.includes("alice") === true, "alice queued behind herself");
    const alice = members.get("alice");
    // Nothing is pushed into the running turn.
    expect(alice?.prompts).toHaveLength(1);
    alice?.release();
    await Promise.all([first, second]);
    expect(alice?.prompts).toHaveLength(2);
    expect(alice?.prompts[1]).toContain("[群聊消息 · 用户]\n改成蓝色\n[图片：/api/v1/media/b.png]");
    expect(alice?.promptOptions[1]).toEqual({ attachments: [image] });
    expect(alice?.prompts[1]).not.toContain("做个按钮");
    expect(assistantTexts(runtime)).toEqual(["好的，蓝色", "第二轮"]);
  });

  it("wakes every other member when a member speaks, not the speaker", async () => {
    const { runtime, members, replies } = harness();
    replies.set("alice", "我来定：用 SQLite");
    await runtime.send({ roomId: "team", text: "用什么数据库" });
    // Bob was woken by Alice's line and found nothing to add; nobody woke Alice for her own line.
    expect(members.get("bob")?.prompts).toHaveLength(2);
    expect(members.get("bob")?.prompts[1]).toContain("[群聊消息 · Alice]\n我来定：用 SQLite");
    expect(members.get("alice")?.prompts).toHaveLength(1);
    expect(assistantTexts(runtime)).toEqual(["我来定：用 SQLite"]);
  });

  it("does not wake anyone for a NO_REPLY turn", async () => {
    const { runtime, members, replies } = harness();
    replies.set("alice", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "随便聊聊" });
    expect(members.get("alice")?.prompts).toHaveLength(1);
    expect(members.get("bob")?.prompts).toHaveLength(1);
  });

  it("gives every member a turn for @所有人", async () => {
    const { runtime, members, replies } = harness();
    replies.set("alice", "admin here");
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@所有人 大家好" });
    expect(assistantTexts(runtime)).toEqual(["admin here"]);
    expect(members.get("alice")?.prompts ?? []).toHaveLength(1);
    // Bob was woken by Alice's line too, found nothing to add, and stayed quiet.
    expect(members.get("bob")?.prompts[0]).toContain("[群聊消息 · 用户]\n@所有人 大家好");
    expect(members.get("bob")?.prompts.length).toBeGreaterThanOrEqual(1);
  });

  it("delivers a wakeup note into the room without posting a user row", async () => {
    const { runtime, members, replies } = harness();
    replies.set("alice", "醒了，正在检查");
    await runtime.followUp("team", "alice", "[WAKEUP] 该检查部署了", { reopen: true });
    expect(assistantTexts(runtime)).toEqual(["醒了，正在检查"]);
    expect(members.get("alice")?.prompts[0]).toContain("[WAKEUP] 该检查部署了");
    expect(runtime.history("team").messages.every((message) => message.role !== "user")).toBe(true);
  });

  it("resumes a paused room when a job result arrives", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", "ping @Bob");
    replies.set("bob", "pong @Alice");
    await runtime.send({ roomId: "team", text: "开始 @Alice" });
    expect(runtime.view("team")?.paused).toBe(true);

    replies.set("alice", "构建完成");
    replies.set("bob", "NO_REPLY");
    await runtime.followUp("team", "alice", "[JOB:done] 构建结束（成功）", { reopen: true });
    expect(runtime.view("team")?.paused).toBe(false);
    expect(assistantTexts(runtime).at(-1)).toBe("构建完成");
  });

  describe("a note from the ask path (the default): relay traffic between bots", () => {
    const ANSWER = "[ASK] Bob 回复了你的问题「查日志」：\n查到了";
    const answer = (runtime: RoomRuntime) => runtime.followUp("team", "alice", ANSWER);

    it("holds the note in a paused room and hands it over once the owner writes", async () => {
      const { runtime, repo, members, replies } = harness();
      replies.set("alice", "ping @Bob");
      replies.set("bob", "pong @Alice");
      await runtime.send({ roomId: "team", text: "开始 @Alice" });
      expect(runtime.view("team")?.paused).toBe(true);
      const before = repo.getRuntimeState("team")?.relayUsed;
      const turns = members.get("alice")?.prompts.length ?? 0;
      const posts = assistantTexts(runtime).length;

      await answer(runtime);

      expect(runtime.view("team")?.paused).toBe(true);
      expect(repo.getRuntimeState("team")?.relayUsed).toBe(before);
      expect(members.get("alice")?.prompts.length).toBe(turns);
      expect(assistantTexts(runtime).length).toBe(posts);

      replies.set("alice", "按回答处理好了");
      replies.set("bob", "NO_REPLY");
      await runtime.send({ roomId: "team", text: "继续" });
      expect(members.get("alice")?.prompts[turns]).toContain("查到了");
      expect(assistantTexts(runtime)).toContain("按回答处理好了");
    });

    // Each note spends one unit and none resets the count, or this room would never pause.
    it("pauses the room once the notes use up the budget", async () => {
      const { runtime, members, replies } = harness();
      replies.set("alice", "NO_REPLY");
      // The test room has two members, so the cap is two × RELAY_CAP_MULTIPLIER.
      for (let i = 0; i < 2 * RELAY_CAP_MULTIPLIER; i += 1) await answer(runtime);
      expect(runtime.view("team")?.paused).toBe(false);
      await answer(runtime);
      expect(runtime.view("team")?.paused).toBe(true);
      expect(systemTexts(runtime).filter((text) => text === RELAY_CAP_NOTICE)).toHaveLength(1);
      expect(members.get("alice")?.prompts).toHaveLength(2 * RELAY_CAP_MULTIPLIER);
    });

    it("lets a job result (reopen) clear the count and restart a paused room", async () => {
      const { runtime, replies } = harness();
      replies.set("alice", "ping @Bob");
      replies.set("bob", "pong @Alice");
      await runtime.send({ roomId: "team", text: "开始 @Alice" });
      expect(runtime.view("team")?.paused).toBe(true);

      replies.set("alice", "构建完成");
      replies.set("bob", "NO_REPLY");
      await runtime.followUp("team", "alice", "[JOB:done] 构建结束（成功）", { reopen: true });

      expect(runtime.view("team")?.paused).toBe(false);
      expect(assistantTexts(runtime).at(-1)).toBe("构建完成");
      // The count was at the cap; had it not been cleared, the next ask note would pause again.
      replies.set("alice", "NO_REPLY");
      await answer(runtime);
      expect(runtime.view("team")?.paused).toBe(false);
    });
  });

  it("gives a note that arrived mid-turn its own turn", async () => {
    const { runtime, members, replies } = harness({ hang: "alice" });
    replies.set("alice", (prompt) => (prompt.includes("检查部署") ? "第二条" : "第一条"));
    replies.set("bob", "NO_REPLY");
    const send = runtime.send({ roomId: "team", text: "@Alice 开始" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's first turn");
    const followUp = runtime.followUp("team", "alice", "[WAKEUP] 检查部署", { reopen: true });
    members.get("alice")?.release();
    await send;
    await followUp;
    expect(assistantTexts(runtime)).toEqual(["第一条", "第二条"]);
    expect(members.get("alice")?.prompts[1]).toContain("[WAKEUP] 检查部署");
  });

  it("forwards files from peers without repeating already-read images", async () => {
    const { runtime, repo, members } = harness();
    const image = { kind: "image" as const, url: "/api/v1/media/a.png", name: "a.png" };
    await runtime.send({ roomId: "team", text: "@Alice 看图", attachments: [image] });
    const alice = members.get("alice");
    expect(alice?.prompts[0]).toContain("[群聊消息 · 用户]\n@Alice 看图\n[图片：/api/v1/media/a.png]");
    expect(alice?.promptOptions[0]).toEqual({ attachments: [image] });

    // Bob's file row reaches Alice as a line; the image she already read is not sent again.
    const file = { kind: "file" as const, url: "/api/v1/media/r.pdf", name: "r.pdf" };
    runtime.postFromBot("team", "bob", "", [file]);
    await runtime.waitForRounds();
    expect(alice?.prompts[1]).toContain("[群聊消息 · Bob]\n[发送了文件：r.pdf]");
    expect(alice?.promptOptions[1]).toEqual({ attachments: [file] });
    expect(repo.getCursor("team", "alice")).toBeDefined();
  });

  it("forwards attachment-only text and PDF uploads to every room member", async () => {
    const { runtime, members } = harness();
    const attachments = [
      { kind: "file" as const, url: "/api/v1/media/notes.txt", name: "notes.txt" },
      { kind: "file" as const, url: "/api/v1/media/report.pdf", name: "report.pdf" },
    ];
    await runtime.send({ roomId: "team", text: "", attachments });
    for (const id of ["alice", "bob"]) {
      expect(members.get(id)?.promptOptions[0]).toEqual({ attachments });
    }
  });

  it("sends an attachment-only owner row as a non-empty fence", async () => {
    const { runtime, members, replies } = harness();
    replies.set("bob", "NO_REPLY");
    const image = { kind: "image" as const, url: "/api/v1/media/a.png" };
    await runtime.send({ roomId: "team", text: "", attachments: [image] });
    expect(members.get("alice")?.prompts[0]).toContain("[群聊消息 · 用户]\n[图片：/api/v1/media/a.png]");
    expect(members.get("alice")?.promptOptions[0]).toEqual({ attachments: [image] });
  });

  it("queues a post for a member who is still busy, after its running turn", async () => {
    const { runtime, members, replies } = harness({ hang: "alice" });
    replies.set("alice", (prompt) => (prompt.includes("文档看完") ? "收到" : "测试跑完了"));
    replies.set("bob", "文档看完了 @Alice");
    const sent = runtime.send({ roomId: "team", text: "@Alice 跑测试 @Bob 看文档" });
    await waitUntil(() => assistantTexts(runtime).includes("文档看完了 @Alice"), "bob's post");
    expect(runtime.view("team")?.queue).toEqual(["alice"]);
    members.get("alice")?.release();
    await sent;
    const alicePrompts = members.get("alice")?.prompts ?? [];
    expect(alicePrompts).toHaveLength(2);
    expect(alicePrompts[1]).toContain("文档看完了 @Alice");
    expect(assistantTexts(runtime)).toEqual(["文档看完了 @Alice", "测试跑完了", "收到"]);
  });

  it("stops endless ping-pong at the relay cap", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", "ping @Bob");
    replies.set("bob", "pong @Alice");
    await runtime.send({ roomId: "team", text: "开始 @Alice" });
    expect(runtime.view("team")?.paused).toBe(true);
    // members × RELAY_CAP_MULTIPLIER posts wake the others; a turn already running may add its own.
    expect(assistantTexts(runtime).length).toBeLessThanOrEqual(2 * RELAY_CAP_MULTIPLIER + 2);
  });

  it("points the speaker's react at the latest room message it read", async () => {
    const { runtime, members, repo } = harness({ hang: "alice" });
    const first = runtime.send({ roomId: "team", text: "@Alice 做个按钮" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's turn");
    const rows = () => repo.listMessagesSince("team").filter((row) => row.role === "user");
    expect(runtime.replyTarget("team", "alice")).toBe(rows()[0]?.id);
    // Only the member speaking has something to react to.
    expect(runtime.replyTarget("team", "bob")).toBeUndefined();
    const second = runtime.send({ roomId: "team", text: "谢谢" });
    await waitUntil(() => runtime.view("team")?.queue.includes("alice") === true, "alice queued behind herself");
    // The new message is not in the running turn, so it is not what the turn reacts to.
    expect(runtime.replyTarget("team", "alice")).toBe(rows()[0]?.id);
    members.get("alice")?.release();
    await Promise.all([first, second]);
    expect(runtime.replyTarget("team", "alice")).toBeUndefined();
  });

  it("ignores follow-ups for a non-member", async () => {
    const { runtime, members } = harness();
    await runtime.followUp("team", "ghost", "[WAKEUP] 不存在的人");
    expect(members.size).toBe(0);
  });

  it("pauses once the members' posts have spent the relay budget, then resumes on the next human message", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", "ping @Bob");
    replies.set("bob", "pong @Alice");
    await runtime.send({ roomId: "team", text: "开始 @Alice" });
    expect(systemTexts(runtime).filter((text) => text === RELAY_CAP_NOTICE)).toHaveLength(1);
    // The last wake the budget allows is asked to wrap up.
    const prompts = [...(members.get("alice")?.prompts ?? []), ...(members.get("bob")?.prompts ?? [])];
    expect(prompts.some((prompt) => prompt.includes(RELAY_LAST_TURN_NOTE))).toBe(true);
    expect(runtime.view("team")?.paused).toBe(true);
    expect(runtime.view("team")?.queue).toEqual([]);

    replies.set("alice", "resumed");
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice 继续" });
    expect(runtime.view("team")?.paused).toBe(false);
    expect(assistantTexts(runtime).at(-1)).toBe("resumed");
  });

  it("answers the sender once the message is posted, not after the round", async () => {
    const { runtime, members } = harness({ hang: "alice" });
    // Resolves while Alice is still mid-turn: the request is answered, the round goes on.
    await runtime.post({ roomId: "team", text: "@Alice 做个按钮" });
    await waitUntil(() => runtime.view("team")?.speakingBotIds[0] === "alice", "alice speaking");
    expect(runtime.history("team").messages.map((message) => message.text)).toEqual(["@Alice 做个按钮"]);
    members.get("alice")?.release();
    await waitUntil(() => runtime.view("team")?.speakingBotIds.length === 0, "round over");
  });

  it("lets members talk it through after everyone answered the owner", async () => {
    const { runtime, replies } = harness();
    let aliceTurns = 0;
    replies.set("alice", () => {
      aliceTurns += 1;
      return aliceTurns === 1 ? "我先说：用 SQLite" : "同意，就这么定";
    });
    replies.set("bob", "Postgres 也行 @Alice 你怎么看");
    await runtime.send({ roomId: "team", text: "@所有人 讨论一下用什么数据库" });
    // Both opening turns, then Bob's @ gives Alice a second word.
    expect(assistantTexts(runtime)).toEqual(["我先说：用 SQLite", "Postgres 也行 @Alice 你怎么看", "同意，就这么定"]);
    expect(runtime.view("team")?.paused).toBe(false);
  });

  it("wakes a paused room when a bot posts from its private chat", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", "ping @Bob");
    replies.set("bob", "pong @Alice");
    await runtime.send({ roomId: "team", text: "开始 @Alice" });
    expect(runtime.view("team")?.paused).toBe(true);
    const bobTurns = members.get("bob")?.prompts.length ?? 0;
    replies.set("bob", "NO_REPLY");
    // Outside any group turn: the owner asked for it, so the budget starts over.
    runtime.postFromBot("team", "alice", "@Bob 再看一下");
    await runtime.waitForRounds();
    expect(runtime.view("team")?.paused).toBe(false);
    expect(members.get("bob")?.prompts.length).toBe(bobTurns + 1);
    expect(members.get("bob")?.prompts.at(-1)).toContain("@Bob 再看一下");
  });

  it("counts a post made from another group's turn against the budget instead of resetting it", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", "ping @Bob");
    replies.set("bob", "pong @Alice");
    await runtime.send({ roomId: "team", text: "开始 @Alice" });
    expect(runtime.view("team")?.paused).toBe(true);
    const leave = enterRoomTurn("alice", "elsewhere");
    try {
      runtime.postFromBot("team", "alice", "@Bob 再看一下");
    } finally {
      leave();
    }
    await runtime.waitForRounds();
    expect(runtime.view("team")?.paused).toBe(true);
  });

  it("lets a member speak mid-turn with message_room and finish without a second reply", async () => {
    const { runtime, members, replies } = harness({ hang: "alice" });
    replies.set("alice", "NO_REPLY");
    const sent = runtime.send({ roomId: "team", text: "@Alice 跑测试 @Bob 等着" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's turn");
    const leave = enterRoomTurn("alice", "team");
    try {
      runtime.postFromBot("team", "alice", "@Bob 我先改完了，你接着测");
    } finally {
      leave();
    }
    // Bob hears it at once, while Alice is still working.
    await waitUntil(() => (members.get("bob")?.prompts.length ?? 0) >= 2, "bob woken by the mid-turn post");
    expect(members.get("bob")?.prompts.at(-1)).toContain("[群聊消息 · Alice]\n@Bob 我先改完了，你接着测");
    members.get("alice")?.release();
    await sent;
    // The turn spoke through the tool: it is not asked again for a reply.
    expect(members.get("alice")?.prompts).toHaveLength(1);
    expect(runtime.view("team")?.paused).toBe(false);
  });

  it("caps a turn's bubbles, message_room ones included", async () => {
    const { runtime, members, replies } = harness({ hang: "alice" });
    replies.set("alice", "four");
    const sent = runtime.send({ roomId: "team", text: "@Alice 说话" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's turn");
    const leave = enterRoomTurn("alice", "team");
    try {
      runtime.postFromBot("team", "alice", "one");
      runtime.postFromBot("team", "alice", "two");
      runtime.postFromBot("team", "alice", "three");
      expect(() => runtime.postFromBot("team", "alice", "four")).toThrow("这一轮已经发了三条");
    } finally {
      leave();
    }
    members.get("alice")?.release();
    await sent;
    // The reply that comes after three posts is the fourth bubble: dropped.
    expect(assistantTexts(runtime)).toEqual(["one", "two", "three"]);
  });

  it("emits received activity for queued speakers before they run", async () => {
    const { runtime, events, replies } = harness();
    replies.set("alice", "ok");
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@所有人 大家好" });
    const received = events.filter(
      (event) => event.type === "bot.activity" && event.activity?.kind === "received",
    );
    expect(received.map((event) => (event.type === "bot.activity" ? event.botId : ""))).toEqual([
      "alice",
      "bob",
    ]);
    expect(received.every((event) => event.type === "bot.activity" && event.activity?.roomId === "team")).toBe(true);
    const firstAgent = events.findIndex(
      (event) =>
        event.type === "message.start" &&
        event.message.role === "assistant",
    );
    const firstReceived = events.findIndex(
      (event) => event.type === "bot.activity" && event.activity?.kind === "received",
    );
    expect(firstReceived).toBeGreaterThanOrEqual(0);
    expect(firstReceived).toBeLessThan(firstAgent);
  });

  it("posts a job-finish line when the model answers NO_REPLY", async () => {
    const { runtime, replies, events } = harness();
    replies.set("alice", "NO_REPLY");
    replies.set("bob", "NO_REPLY");
    await runtime.followUp("team", "alice", "[JOB:done] 构建 结束（成功，用时 3 分钟）\nlast log", { reopen: true });
    expect(systemTexts(runtime)).toEqual(["后台任务「构建」已完成（成功，用时 3 分钟）：last log"]);
    expect(
      events.some(
        (event) =>
          event.type === "message.end" &&
          event.message.origin === "job" &&
          event.message.text.includes("后台任务「构建」已完成"),
      ),
    ).toBe(true);
  });

  it("does not post a NO_REPLY turn", async () => {
    const { runtime, replies, events } = harness();
    replies.set("alice", "NO_REPLY");
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@所有人 没事就别回" });
    expect(assistantTexts(runtime)).toEqual([]);
    expect(runtime.history("team").messages.map((message) => message.role)).toEqual(["user"]);
    expect(
      events.some(
        (event) =>
          event.type === "message.end" &&
          event.message.role === "assistant" &&
          event.message.text === "NO_REPLY",
      ),
    ).toBe(false);
  });

  it("keeps what a member said before ending its turn with NO_REPLY", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", "安排好了。@Bob 请定菜单\n---\nNO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice 周六请客" });
    expect(assistantTexts(runtime)).toEqual(["安排好了。@Bob 请定菜单"]);
    // Bob read Alice's line in the turn the owner started; the wake it earned has nothing new.
    expect(members.get("bob")?.prompts.length).toBe(1);
    expect(members.get("bob")?.prompts[0]).toContain("[群聊消息 · Alice]\n安排好了。@Bob 请定菜单");
  });

  it("posts a visible error row when a member turn fails", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", () => {
      throw new Error("401 unauthorized");
    });
    await runtime.send({ roomId: "team", text: "问一下 @Alice" });
    expect(systemTexts(runtime)).toEqual(["出错了：401 unauthorized"]);
    expect(runtime.view("team")?.speakingBotIds).toEqual([]);
    expect(assistantTexts(runtime)).toEqual([]);
  });

  it("aborts the current speaker and clears the queue", async () => {
    const { runtime, members } = harness({ hang: "alice" });
    const sending = runtime.send({ roomId: "team", text: "@Alice 开始" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) > 0, "alice prompt started");
    // A second message while she works queues her behind her own turn.
    await runtime.post({ roomId: "team", text: "还有一件事" });
    await waitUntil(() => runtime.view("team")?.speakingBotIds.join() === "alice", "only alice speaking");
    expect(runtime.view("team")?.queue).toEqual(["alice"]);
    await runtime.abort("team");
    await sending;
    expect(runtime.view("team")?.speakingBotIds).toEqual([]);
    expect(runtime.view("team")?.queue).toEqual([]);
    expect(assistantTexts(runtime)).toEqual([]);
  });

  it("drops late output and clears an unfinished streamed reply when a room is stopped", async () => {
    const { runtime, members, events } = harness({ hang: "alice" });
    const sending = runtime.send({ roomId: "team", text: "开始" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) > 0, "alice's turn");
    const alice = members.get("alice");
    const tool = {
      id: "existing-tool", botId: "alice", messageId: "steps", name: "bash",
      class: "activity" as const, summary: "bash", status: "running" as const, startedAt: 1,
    };
    alice?.emitRaw({ type: "tool.update", tool });
    alice?.emitRaw({ type: "message.delta", botId: "alice", messageId: "draft", textDelta: "还没写完" });

    const stopping = runtime.abort("team");
    alice?.emitRaw({ type: "message.delta", botId: "alice", messageId: "draft", textDelta: "迟到的文字" });
    alice?.emitRaw({ type: "message.start", message: {
      id: "late-notice", botId: "alice", role: "system", text: "迟到的通知", createdAt: 1,
    } });
    alice?.emitRaw({ type: "tool.update", tool: { ...tool, id: "late-tool", messageId: "late-steps" } });
    alice?.emitRaw({ type: "tool.update", tool: { ...tool, status: "cancelled", endedAt: 2 } });
    await stopping;
    await sending;

    expect(events.some((event) => event.type === "message.delta" && event.textDelta === "迟到的文字")).toBe(false);
    expect(systemTexts(runtime)).toEqual([]);
    expect(runtime.history("team").tools).toMatchObject([{ id: "existing-tool", status: "cancelled" }]);
    expect(events.findLast((event) => event.type === "message.end" && event.messageId === "draft")).toMatchObject({
      message: { text: "" },
    });
  });

  it("keeps the transcript across a runtime restart", async () => {
    const first = harness();
    first.replies.set("alice", "remember me");
    await first.runtime.send({ roomId: "team", text: "@Alice 记一下" });
    const saved = first.runtime.history("team").messages.map((message) => ({
      role: message.role,
      text: message.text,
      botId: message.botId,
      roomId: message.roomId,
    }));
    expect(saved.some((message) => message.text === "remember me")).toBe(true);
    await first.runtime.dispose();

    const events: ServerEvent[] = [];
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-rooms-"));
    dirs.push(dataDir);
    const restarted = createRoomRuntime({
      repo: first.repo,
      bots: {
        get(id: string) {
          if (id === "alice") return { id: "alice", name: "Alice" };
          if (id === "bob") return { id: "bob", name: "Bob" };
          return undefined;
        },
      },
      dataDir,
      broadcast: (event) => {
        events.push(event);
      },
      createMemberSession: async () => {
        throw new Error("should not speak on restart");
      },
    });
    expect(
      restarted.history("team").messages.map((message) => ({
        role: message.role,
        text: message.text,
        botId: message.botId,
        roomId: message.roomId,
      })),
    ).toEqual(saved);
    expect(restarted.view("team")?.speakingBotIds).toEqual([]);
    expect(events).toEqual([]);
  });

  it("validates members and refuses deleting a room admin", () => {
    const { runtime } = harness();
    expect(() =>
      runtime.create({
        id: "tiny",
        name: "太小",
        memberIds: ["alice"],
        adminId: "alice",
      }),
    ).toThrow(/2 到 8/);
    expect(() => runtime.assertBotDeletable("alice")).toThrow(/管理员/);
    runtime.assertBotDeletable("bob");
  });

  it("does not enqueue a bot that @mentions itself", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", "I got this @Alice");
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice hi" });
    expect(assistantTexts(runtime)).toEqual(["I got this @Alice"]);
    expect(members.get("alice")?.prompts).toHaveLength(1);
  });

  it("prompts a new runtime on the same database only with rows after the cursor", async () => {
    const first = harness();
    first.replies.set("alice", "first reply");
    await first.runtime.send({ roomId: "team", text: "@Alice 第一条" });
    await first.runtime.dispose();

    const members = new Map<string, ScriptedMember>();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-rooms-"));
    dirs.push(dataDir);
    const restarted = createRoomRuntime({
      repo: first.repo,
      bots: {
        get(id: string) {
          if (id === "alice") return { id: "alice", name: "Alice" };
          if (id === "bob") return { id: "bob", name: "Bob" };
          return undefined;
        },
      },
      dataDir,
      broadcast: () => undefined,
      createMemberSession: async (_roomId, botId) => {
        const member = new ScriptedMember(botId, (prompt) => (prompt.includes("第二条") ? "second reply" : "NO_REPLY"), false);
        members.set(botId, member);
        return member;
      },
    });

    await restarted.send({ roomId: "team", text: "@Alice 第二条" });
    const prompt = members.get("alice")?.prompts[0] ?? "";
    expect(prompt).toContain("第二条");
    expect(prompt).not.toContain("第一条");
    expect(prompt).not.toContain("first reply");
  });

  it("delivers a human row posted during a member's turn on its next turn", async () => {
    const { runtime, repo, replies, members } = harness();
    let injected = false;
    replies.set("alice", () => {
      if (!injected) {
        injected = true;
        repo.insertMessage({
          id: "mid-turn",
          roomId: "team",
          authorBotId: "",
          role: "user",
          text: "临时插话",
          createdAt: 150,
        });
      }
      return "收到";
    });

    await runtime.send({ roomId: "team", text: "@Alice 第一条" });
    expect(members.get("alice")?.prompts[0]).not.toContain("临时插话");

    await runtime.send({ roomId: "team", text: "@Alice 第二条" });
    const prompts = members.get("alice")?.prompts ?? [];
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("临时插话");
    expect(prompts[1]).toContain("第二条");
  });

  it("sends the room header once per member session", async () => {
    const { runtime, members, replies } = harness();
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@所有人 第一条" });
    await runtime.send({ roomId: "team", text: "@Alice 第二条" });
    const prompts = members.get("alice")?.prompts ?? [];
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("[群聊设定]");
    expect(prompts[1]).not.toContain("[群聊设定]");
    expect(members.get("bob")?.prompts[0]).toContain("[群聊设定]");
  });

  it("keeps persisted cursors when the runtime only disposes sessions", async () => {
    const { runtime, repo } = harness();
    await runtime.send({ roomId: "team", text: "@Alice hi" });
    expect(repo.getCursor("team", "alice")).toBeDefined();
    await runtime.dispose();
    expect(repo.getCursor("team", "alice")).toBeDefined();
  });

  it("clears persisted cursors on room reset", async () => {
    const { runtime, repo } = harness();
    await runtime.send({ roomId: "team", text: "@Alice hi" });
    expect(repo.getCursor("team", "alice")).toBeDefined();
    await runtime.reset("team");
    expect(repo.getCursor("team", "alice")).toBeUndefined();
  });

  it("gives an unaddressed line to every member in the same round", async () => {
    const { runtime, members, replies } = harness();
    replies.set("bob", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "我们用 React" });
    const prompt = members.get("bob")?.prompts[0] ?? "";
    expect(prompt).toContain("[群聊消息 · 用户]\n我们用 React");
  });

  it("posts a bot bubble into the room without starting that bot's turn", async () => {
    const { runtime, members, events } = harness();
    runtime.postFromBot("team", "alice", "我从私聊过来的");
    await runtime.waitForRounds();
    expect(assistantTexts(runtime)).toEqual(["我从私聊过来的"]);
    expect(members.get("alice")?.prompts ?? []).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === "message.end" &&
          event.message.text === "我从私聊过来的" &&
          event.message.botId === "alice" &&
          event.message.roomId === "team",
      ),
    ).toBe(true);
  });

  it("wakes the other members from a tool post, not the poster", async () => {
    const { runtime, members, replies } = harness();
    replies.set("bob", "bob got it");
    runtime.postFromBot("team", "alice", "@Bob 看一下");
    await runtime.waitForRounds();
    expect(assistantTexts(runtime)).toEqual(["@Bob 看一下", "bob got it"]);
    // Alice only hears Bob's answer; her own post never woke her.
    expect(members.get("alice")?.prompts).toHaveLength(1);
    expect(members.get("alice")?.prompts[0]).toContain("[群聊消息 · Bob]\nbob got it");
  });

  it("refuses a tool post from a bot that is not a member", () => {
    const { runtime } = harness();
    expect(() => runtime.postFromBot("team", "cara", "hi")).toThrow("你不是这个群的成员");
  });

  it("rebuilds a member session when its settings or memory change, keeping its cursors", async () => {
    let memory = "v1";
    const { runtime, members, replies } = harness({ memberSignature: () => memory });
    replies.set("alice", "NO_REPLY");
    await runtime.send({ roomId: "team", text: "@Bob 一" });
    const bob = members.get("bob");
    expect(bob?.disposed).toBe(false);
    await runtime.send({ roomId: "team", text: "@Bob 二" });
    expect(bob?.disposed).toBe(false);
    memory = "v2";
    await runtime.send({ roomId: "team", text: "@Bob 三" });
    expect(bob?.disposed).toBe(true);
    const last = bob?.prompts.at(-1) ?? "";
    expect(last).toContain("三");
    expect(last).not.toContain("[群聊消息 · 用户]\n@Bob 二");
  });

  it("discards an assistant draft that is followed by a tool call", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", "looking up @Bob\n<!--tool-->\n---\n查完了");
    await runtime.send({ roomId: "team", text: "@Alice 查一下" });
    // The draft is not said in the room; its row is the empty one the tool step hangs under.
    expect(assistantTexts(runtime)).toEqual(["", "查完了"]);
    // The draft was thinking, not speech: nobody reads it, and its @ wakes no one.
    expect((members.get("bob")?.prompts ?? []).join("\n")).not.toContain("looking up");
  });

  it("asks once for a reply when a turn ends right after its tools", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", (prompt) =>
      prompt.includes("还没在群里说话") ? "查到了：明天晴" : "我查一下\n<!--tool-->",
    );
    await runtime.send({ roomId: "team", text: "@Alice 明天天气" });
    expect(assistantTexts(runtime)).toEqual(["", "查到了：明天晴"]);
    expect(members.get("alice")?.prompts).toHaveLength(2);
    expect(runtime.history("team").tools).toHaveLength(1);
  });

  it("does not nudge a turn that ends on NO_REPLY after its tools", async () => {
    const { runtime, replies, members } = harness();
    replies.set("alice", "我查一下\n<!--tool-->\n---\nNO_REPLY");
    await runtime.send({ roomId: "team", text: "@Alice 看看" });
    expect(assistantTexts(runtime)).toEqual([""]);
    expect(members.get("alice")?.prompts).toHaveLength(1);
  });

  it("hangs a turn's tool steps under the message that ran them", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", "scratch\n<!--tool-->\n---\n结果在这里");
    await runtime.send({ roomId: "team", text: "@Alice 查一下" });
    const history = runtime.history("team");
    const assistants = history.messages.filter((message) => message.role === "assistant");
    // The steps keep their place: above the answer they produced, not folded under it.
    expect(assistants.map((message) => message.text)).toEqual(["", "结果在这里"]);
    expect(history.tools).toHaveLength(1);
    expect(history.tools[0]?.name).toBe("bash");
    expect(history.tools[0]?.messageId).toBe(assistants[0]?.id);
  });

  it("broadcasts a tool step live, before the answer of its turn", async () => {
    const { runtime, replies, events } = harness();
    replies.set("alice", "scratch\n<!--tool-->\n---\n结果在这里");
    await runtime.send({ roomId: "team", text: "@Alice 查一下" });
    const stepRow = events.findIndex(
      (event) => event.type === "message.end" && event.message.role === "assistant" && event.message.text === "",
    );
    const tool = events.findIndex((event) => event.type === "tool.update");
    const answer = events.findIndex(
      (event) => event.type === "message.end" && event.message.text === "结果在这里",
    );
    expect(stepRow).toBeGreaterThanOrEqual(0);
    expect(stepRow).toBeLessThan(tool);
    expect(tool).toBeLessThan(answer);
  });

  it("streams the speaking member's reply into the room", async () => {
    const { runtime, replies, events } = harness();
    replies.set("alice", "磁盘用了 54%");
    await runtime.send({ roomId: "team", text: "@Alice 看一下磁盘" });
    const streamed = events.flatMap((event) =>
      event.type === "message.delta" && event.roomId === "team" && event.botId === "alice" ? [event.textDelta] : [],
    );
    expect(streamed.join("")).toBe("磁盘用了 54%");
  });

  it("takes a streamed draft back when the text was only thinking beside a tool", async () => {
    const { runtime, replies, events } = harness();
    replies.set("alice", "我先看一下\n<!--tool-->\n---\n结果在这里");
    await runtime.send({ roomId: "team", text: "@Alice 查一下" });
    const draftId = "alice-1";
    const streamedFirst = events.findIndex(
      (event) => event.type === "message.delta" && event.messageId === draftId,
    );
    const lastWord = events.findLastIndex(
      (event) => event.type === "message.end" && event.messageId === draftId,
    );
    expect(streamedFirst).toBeGreaterThanOrEqual(0);
    expect(lastWord).toBeGreaterThan(streamedFirst);
    const settled = events[lastWord];
    expect(settled?.type === "message.end" ? settled.message.text : undefined).toBe("");
  });

  it("keeps a turn's tool steps after a restart", async () => {
    const first = harness();
    first.replies.set("alice", "scratch\n<!--tool-->\n---\n结果在这里");
    await first.runtime.send({ roomId: "team", text: "@Alice 查一下" });
    const before = first.runtime.history("team");
    expect(before.tools).toHaveLength(1);

    // Same database, new process: the steps must come back with their messages.
    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    const after = second.runtime.history("team");
    expect(after.messages.map((message) => message.text)).toEqual(
      before.messages.map((message) => message.text),
    );
    expect(after.tools).toHaveLength(1);
    expect(after.tools[0]).toMatchObject({
      name: "bash",
      status: "ok",
      roomId: "team",
      messageId: before.tools[0]?.messageId,
    });
  });

  it("posts at most three assistant messages in one turn", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", "one\n---\ntwo\n---\nthree\n---\nfour");
    await runtime.send({ roomId: "team", text: "@Alice 说四句" });
    expect(assistantTexts(runtime)).toEqual(["one", "two", "three"]);
  });

  it("persists the queue while a member is speaking and clears it when idle", async () => {
    const { runtime, repo, members } = harness({ hang: "alice" });
    const sending = runtime.send({ roomId: "team", text: "@Alice 开始" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) > 0, "alice prompt started");
    // A second message queues Alice behind her own running turn.
    await runtime.post({ roomId: "team", text: "还有" });
    await waitUntil(() => runtime.view("team")?.speakingBotIds.join() === "alice", "only alice speaking");
    await waitUntil(() => repo.getRuntimeState("team")?.queue.includes("alice") === true, "alice queued");
    expect(repo.getRuntimeState("team")).toMatchObject({
      speakers: [{ botId: "alice" }],
      queue: ["alice"],
      paused: false,
    });
    members.get("alice")?.release();
    await sending;
    expect(repo.getRuntimeState("team")).toBeUndefined();
  });

  it("restores the queue and lets an interrupted speaker talk once", async () => {
    const first = harness();
    first.repo.insertMessage({
      id: "u1",
      roomId: "team",
      authorBotId: "",
      role: "user",
      text: "@Alice @bob 开始",
      createdAt: 1,
    });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice", speakAfter: { createdAt: 1, id: "u1" } }],
      queue: ["bob"],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    // A restart resumes the round in the background; the test waits for it like startup would not.
    await second.runtime.waitForRounds();
    expect(assistantTexts(second.runtime)).toEqual(["ok", "ok"]);
    // Alice is resumed once, with the restart note; each also hears the other's line afterwards.
    expect(second.members.get("alice")?.prompts.filter((prompt) => prompt.includes(RESTART_INTERRUPTED_NOTE))).toHaveLength(1);
    expect(second.members.get("bob")?.prompts[0]).toContain("@Alice @bob 开始");
    expect(first.repo.getRuntimeState("team")).toBeUndefined();
  });

  it("skips a speaker who already posted after the crash and still wakes the others", async () => {
    const first = harness();
    first.repo.insertMessage({
      id: "u1",
      roomId: "team",
      authorBotId: "",
      role: "user",
      text: "@Alice 开始",
      createdAt: 1,
    });
    first.repo.insertMessage({
      id: "a1",
      roomId: "team",
      authorBotId: "alice",
      role: "assistant",
      text: "@Bob 接上",
      createdAt: 2,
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

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    // Alice is not run again for the turn she finished; she only hears Bob's answer.
    expect((second.members.get("alice")?.prompts ?? []).filter((prompt) => prompt.includes(RESTART_INTERRUPTED_NOTE))).toEqual([]);
    expect(second.members.get("bob")?.prompts).toHaveLength(1);
    expect(assistantTexts(second.runtime)).toEqual(["@Bob 接上", "ok"]);
  });

  it("does not repeat the first autonomous room reply after a restart", async () => {
    const first = harness();
    // A job/wakeup started the room's very first turn: there was no row to snapshot yet.
    first.repo.insertMessage({
      id: "first-reply", roomId: "team", authorBotId: "alice", role: "assistant",
      text: "首次任务已完成", createdAt: 1,
    });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice" }], queue: [], paused: false, relayUsed: 0, round: 1, followUps: {},
    });

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();

    expect(second.members.get("alice")?.prompts ?? []).toEqual([]);
    expect(assistantTexts(second.runtime)).toEqual(["首次任务已完成"]);
    expect(second.members.get("bob")?.prompts[0]).toContain("首次任务已完成");
  });

  it("keeps an in-flight follow-up through restart and consumes it once", async () => {
    const first = harness({ hang: "alice" });
    const sending = first.runtime.followUp("team", "alice", "[JOB:done] UNIQUE_RESULT_PAYLOAD", { reopen: true });
    await waitUntil(() => (first.members.get("alice")?.prompts.length ?? 0) > 0, "job prompt started");
    first.runtime.stop();
    await first.members.get("alice")?.abort();
    await sending;

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.members.get("alice")?.prompts.filter((prompt) => prompt.includes("UNIQUE_RESULT_PAYLOAD"))).toHaveLength(1);
    expect(first.repo.getRuntimeState("team")).toBeUndefined();

    const third = restartOn(first.repo);
    await third.runtime.restore();
    await third.runtime.waitForRounds();
    expect(third.members.size).toBe(0);
  });

  it("atomically accepts a job result into the durable room queue before answering", async () => {
    const first = harness({ hang: "alice" });
    first.jobs.create({ id: "job-1", botId: "alice", title: "任务", kind: "agent", spec: { roomId: "team" }, status: "succeeded" });
    // Model the server's delivery retry after the room accepted the result but before a reply.
    const options = { reopen: true, completedJobId: "job-1" };
    const sending = first.runtime.followUp("team", "alice", "[JOB:done] DURABLE_HANDOFF", options);
    await waitUntil(() => (first.members.get("alice")?.prompts.length ?? 0) > 0, "job prompt started");
    const acceptedAt = first.jobs.get("job-1")?.deliveredAt;
    first.runtime.stop();
    await first.members.get("alice")?.abort();
    await sending;
    expect(acceptedAt).toEqual(expect.any(Number));

    const second = restartOn(first.repo, { jobs: first.jobs });
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    await second.runtime.followUp("team", "alice", "[JOB:done] DURABLE_HANDOFF", options);
    expect(second.members.get("alice")?.prompts.filter((prompt) => prompt.includes("DURABLE_HANDOFF"))).toHaveLength(1);
  });

  it("does not replay answered follow-ups but preserves notes arriving during the turn", async () => {
    const first = harness({ hang: "alice" });
    const sending = first.runtime.followUp("team", "alice", "[JOB:done] ALREADY_ANSWERED", { reopen: true });
    await waitUntil(() => (first.members.get("alice")?.prompts.length ?? 0) > 0, "job prompt started");
    const later = first.runtime.followUp("team", "alice", "[WAKEUP] STILL_OWED", { reopen: true });
    first.repo.insertMessage({
      id: "answer-before-crash", roomId: "team", authorBotId: "alice", role: "assistant",
      text: "已完成", createdAt: 150,
    });
    first.runtime.stop();
    await first.members.get("alice")?.abort();
    await Promise.all([sending, later]);

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    const prompts = second.members.get("alice")?.prompts ?? [];
    expect(prompts.some((prompt) => prompt.includes("ALREADY_ANSWERED"))).toBe(false);
    expect(prompts.filter((prompt) => prompt.includes("STILL_OWED"))).toHaveLength(1);
  });

  it("does not keep a second in-memory copy when the atomic job handoff fails", async () => {
    const first = harness();
    first.jobs.create({ id: "job-1", botId: "alice", title: "任务", kind: "agent", spec: { roomId: "team" }, status: "succeeded" });
    const accept = vi.spyOn(first.jobs, "acceptResult").mockImplementationOnce(() => { throw new Error("disk failure"); });
    const options = { reopen: true, completedJobId: "job-1" };
    try {
      await expect(first.runtime.followUp("team", "alice", "[JOB:done] RETRY_ONCE", options)).rejects.toThrow("disk failure");
    } finally {
      accept.mockRestore();
    }
    await first.runtime.send({ roomId: "team", text: "@Alice 先看这个" });
    await first.runtime.followUp("team", "alice", "[JOB:done] RETRY_ONCE", options);
    expect(first.members.get("alice")?.prompts.filter((prompt) => prompt.includes("RETRY_ONCE"))).toHaveLength(1);
  });

  it("does not replay a follow-up whose fallback line was posted before a crash", async () => {
    const first = harness({ hang: "alice" });
    const quiet = "[JOB:quiet] 编码（id-1）已经 16 分钟没有新输出，仍在运行。";
    const fallback = "后台任务「编码」已经 16 分钟没有新输出，仍在运行";
    const sending = first.runtime.followUp("team", "alice", quiet, { reopen: true });
    await waitUntil(() => (first.members.get("alice")?.prompts.length ?? 0) > 0, "job prompt started");
    first.repo.insertMessage({
      id: "fallback-before-crash", roomId: "team", authorBotId: "alice", role: "system",
      text: fallback, createdAt: 150,
    });
    first.runtime.stop();
    await first.members.get("alice")?.abort();
    await sending;

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.members.get("alice")?.prompts ?? []).toEqual([]);
    expect(systemTexts(second.runtime)).toEqual([fallback]);
  });

  it("posts a job's end line when the result arrives, before the member answers in text", async () => {
    const { runtime } = harness();
    await runtime.followUp("team", "alice", "[JOB:done] 构建 结束（成功，用时 2 分钟）\nok", { reopen: true });
    await runtime.waitForRounds();
    expect(runtime.history("team").messages.map((message) => [message.role, message.text])).toEqual([
      ["system", "后台任务「构建」已完成（成功，用时 2 分钟）：ok"],
      ["assistant", "ok"],
    ]);
  });

  it("resumes a job turn cut off after its end line, without posting the line again", async () => {
    const first = harness({ hang: "alice" });
    const line = "后台任务「构建」已完成（成功，用时 2 分钟）：ok";
    const sending = first.runtime.followUp("team", "alice", "[JOB:done] 构建 结束（成功，用时 2 分钟）\nok", { reopen: true });
    await waitUntil(() => (first.members.get("alice")?.prompts.length ?? 0) > 0, "job prompt started");
    expect(systemTexts(first.runtime)).toEqual([line]);
    first.runtime.stop();
    await first.members.get("alice")?.abort();
    await sending;

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.members.get("alice")?.prompts.some((prompt) => prompt.includes("构建 结束"))).toBe(true);
    expect(systemTexts(second.runtime)).toEqual([line]);
  });

  it("still resumes a cut-off turn when another job's end line landed during it", async () => {
    const first = harness({ hang: "alice" });
    const sending = first.runtime.followUp("team", "alice", "[WAKEUP] 该检查部署了", { reopen: true });
    await waitUntil(() => (first.members.get("alice")?.prompts.length ?? 0) > 0, "wakeup prompt started");
    // The line is the member's system row, after the cut-off turn began; it is not that turn's fallback.
    const other = first.runtime.followUp("team", "alice", "[JOB:done] 构建 结束（成功，用时 2 分钟）\nok", { reopen: true });
    expect(systemTexts(first.runtime)).toEqual(["后台任务「构建」已完成（成功，用时 2 分钟）：ok"]);
    first.runtime.stop();
    await first.members.get("alice")?.abort();
    await Promise.all([sending, other]);

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.members.get("alice")?.prompts.some((prompt) => prompt.includes("该检查部署了"))).toBe(true);
  });

  it("gives the turn back to a speaker cut off mid-tool, whose only row is its empty step row", async () => {
    const first = harness();
    first.repo.insertMessage({
      id: "u1",
      roomId: "team",
      authorBotId: "",
      role: "user",
      text: "@Alice 开始",
      createdAt: 1,
    });
    first.repo.insertMessage({ id: "step1", roomId: "team", authorBotId: "alice", role: "assistant", text: "", createdAt: 2 });
    first.repo.setRuntimeState("team", {
      speakers: [{ botId: "alice", speakAfter: { createdAt: 1, id: "u1" } }],
      queue: [],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.members.get("alice")?.prompts.filter((prompt) => prompt.includes(RESTART_INTERRUPTED_NOTE))).toHaveLength(1);
    expect(assistantTexts(second.runtime)).toContain("ok");
  });

  it("wakes a member whose job result arrived mid-turn, before a restart dropped the turn", async () => {
    const first = harness();
    first.repo.setRuntimeState("team", {
      speakers: [],
      queue: [],
      paused: false,
      relayUsed: 0,
      round: 1,
      followUps: { alice: ["[JOB:done] 测试跑完了"] },
    });
    await first.runtime.dispose();

    const second = restartOn(first.repo);
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.members.get("alice")?.prompts).toHaveLength(1);
    expect(second.members.get("alice")?.prompts[0]).toContain("测试跑完了");
    expect(first.repo.getRuntimeState("team")).toBeUndefined();
  });

  it("restores a paused room without draining", async () => {
    const first = harness();
    first.repo.setRuntimeState("team", {
      speakers: [],
      queue: [],
      paused: true,
      relayUsed: 4,
      round: 2,
      followUps: {},
    });
    await first.runtime.dispose();

    const second = restartOn(first.repo, {
      createMemberSession: async () => {
        throw new Error("should not speak while paused");
      },
    });
    await second.runtime.restore();
    await second.runtime.waitForRounds();
    expect(second.runtime.view("team")?.paused).toBe(true);
    expect(first.repo.getRuntimeState("team")?.paused).toBe(true);
  });

  it("posts an image a member produced with a tool", async () => {
    const { runtime, replies } = harness();
    replies.set("alice", "画好了\n<!--image-->");
    await runtime.send({ roomId: "team", text: "@Alice 画张图" });
    const messages = runtime
      .history("team")
      .messages.filter((message) => message.role === "assistant");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe("");
    expect(messages[0]?.attachments).toEqual([
      { kind: "image", url: "/media/pic.png", name: "pic.png" },
    ]);
  });

  it("stores image-only message_room posts with their attachments", () => {
    const { runtime } = harness();
    runtime.postFromBot("team", "alice", "", [
      { kind: "image", url: "/media/x.png", name: "x.png" },
    ]);
    const messages = runtime
      .history("team")
      .messages.filter((message) => message.role === "assistant");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe("");
    expect(messages[0]?.attachments).toEqual([
      { kind: "image", url: "/media/x.png", name: "x.png" },
    ]);
  });
});

describe("room admin tools", () => {
  function adminDeps(runtime: RoomRuntime, selfBotId = "alice") {
    return {
      selfBotId,
      listRooms: () => runtime.listConfigs(),
      listBots: () => [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "cara", name: "Cara" },
      ],
      newRoomId: () => "room-new",
      createRoom: (input: CreateRoomRequest) => runtime.create(input),
      updateRoom: (id: string, patch: UpdateRoomRequest) => runtime.update(id, patch),
    };
  }

  it("creates a room through the runtime and broadcasts room.update", async () => {
    const { runtime, events } = harness();
    const tool = createCreateRoomTool(adminDeps(runtime));
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    const before = events.length;
    const result = await tool.execute(
      "c1",
      { name: "评审", members: ["Bob", "cara"], topic: "看代码" },
      undefined,
      undefined,
      context,
    );
    expect(result.content).toEqual([
      { type: "text", text: "已建群「评审」（id: room-new），成员：Alice、Bob、Cara。" },
    ]);
    expect(runtime.listConfigs().find((room) => room.id === "room-new")).toMatchObject({
      name: "评审",
      memberIds: ["alice", "bob", "cara"],
      adminId: "alice",
      topic: "看代码",
    });
    const updates = events
      .slice(before)
      .filter((event) => event.type === "room.update" && event.room.id === "room-new");
    expect(updates).toHaveLength(1);
  });

  it("updates members through the runtime and rejects a non-admin", async () => {
    const { runtime, events } = harness();
    const tool = createUpdateRoomTool(adminDeps(runtime));
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    const before = events.length;
    await tool.execute(
      "c1",
      { room: "协作", add: ["cara"], remove: ["bob"], name: "评审组" },
      undefined,
      undefined,
      context,
    );
    expect(runtime.listConfigs().find((room) => room.id === "team")).toMatchObject({
      name: "评审组",
      memberIds: ["alice", "cara"],
    });
    const update = events
      .slice(before)
      .find((event) => event.type === "room.update" && event.room.id === "team");
    expect(update).toMatchObject({ room: { memberIds: ["alice", "cara"] } });

    const bobTool = createUpdateRoomTool(adminDeps(runtime, "bob"));
    await expect(
      bobTool.execute("c1", { room: "team", name: "x" }, undefined, undefined, context),
    ).rejects.toThrow("只有群管理员能修改群聊");
  });
});


describe("model fallback", () => {
  it("reaches the group with the room's id instead of vanishing", async () => {
    const { runtime, events, members } = harness({ hang: "alice" });
    const send = runtime.send({ roomId: "team", text: "@Alice 开始" });
    await waitUntil(() => (members.get("alice")?.prompts.length ?? 0) === 1, "alice's turn");
    members.get("alice")?.emitRaw({
      type: "model.fallback",
      botId: "alice",
      roomId: "team",
      from: "a/model",
      to: "b/model",
      reason: "provider down",
      at: 1,
    });
    expect(events.filter((event) => event.type === "model.fallback")).toEqual([
      {
        type: "model.fallback",
        botId: "alice",
        roomId: "team",
        from: "a/model",
        to: "b/model",
        reason: "provider down",
        at: 1,
      },
    ]);
    members.get("alice")?.release();
    await send;
  });
});
