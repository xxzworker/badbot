import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, TranscriptContext } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { readHistory } from "./history.js";
import { ROOM_REPLY_NUDGE } from "./rooms/errors.js";
import { createRoomRuntime, type RoomMemberSession } from "./rooms/runtime.js";
import { PROGRESS_NUDGE_TEXT } from "./session-events.js";
import { openDb } from "./store/db.js";
import { migrate } from "./store/migrations.js";
import { RoomsRepo } from "./store/rooms-repo.js";
import { closeQuietly } from "./store/test-helpers.js";
import { textToolResult } from "./tools/result.js";

const dataDirs: string[] = [];
const databases: ReturnType<typeof openDb>[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
  for (const database of databases.splice(0)) closeQuietly(database);
});

function newDataDir(prefix: string): string {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  dataDirs.push(dataDir);
  return dataDir;
}

/** Everything the provider was sent, as one searchable string. */
function transcriptOf(context: TranscriptContext): string {
  return JSON.stringify(context.messages);
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function messagesOf(context: TranscriptContext): string {
  return context.messages.map((message) => JSON.stringify(message)).join("\n");
}

const probe = defineTool({
  name: "probe",
  label: "探针",
  description: "测试用：记一次调用",
  parameters: Type.Object({ n: Type.Number() }),
  async execute() {
    return textToolResult("ok");
  },
});

const failingProbe = defineTool({
  name: "probe",
  label: "探针",
  description: "测试用：总是失败",
  parameters: Type.Object({}),
  async execute() {
    throw new Error("远程主机连不上");
  },
});

/** Room member whose scripted turn can leave text next to a tool card (a discarded draft). */
class DraftMember implements RoomMemberSession {
  readonly prompts: string[] = [];
  private readonly listeners = new Set<(event: ServerEvent) => void>();
  constructor(
    readonly botId: string,
    private readonly script: (prompt: string) => string[],
  ) {}
  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
    for (const step of this.script(text)) {
      const [body, marker] = step.split("\u0000");
      const text = body ?? "";
      const id = `${this.botId}-${String(this.prompts.length)}-${String(Math.random())}`;
      const message = { id, botId: this.botId, role: "assistant" as const, text, createdAt: 1 };
      this.emit({ type: "message.start", message });
      this.emit({ type: "message.end", botId: this.botId, messageId: id, message });
      if (marker === "tool") {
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
    }
  }
  emit(event: ServerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  async abort(): Promise<void> {}
  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async dispose(): Promise<void> {
    this.listeners.clear();
  }
}

describe("runtime behaviours: fake provider scenarios", () => {
  it("PRO-08 nudges a chat that keeps calling tools without saying anything, and the note reaches the model", async () => {
    registerFakeProvider();
    const contexts: string[] = [];
    const record =
      (reply: () => ReturnType<typeof fauxAssistantMessage>) =>
      (context: TranscriptContext): ReturnType<typeof fauxAssistantMessage> => {
        contexts.push(transcriptOf(context));
        return reply();
      };
    const toolOnly = (index: number) => () =>
      fauxAssistantMessage(
        [fauxToolCall("probe", { n: index } as JsonObject, { id: `probe-${String(index)}` })],
        { stopReason: "toolUse" },
      );
    const steps: FauxResponseStep[] = [
      record(toolOnly(1)),
      record(toolOnly(2)),
      record(toolOnly(3)),
      record(toolOnly(4)),
      record(() => fauxAssistantMessage("做完了")),
    ];
    setFakeProviderResponses(steps);
    const session = await createPiBotSession({
      botId: "main",
      dataDir: newDataDir("pibot-scen-nudge-"),
      model: "fake/echo",
      tools: [probe],
    });
    await session.prompt("一直做");
    await session.dispose();

    // Nothing shown yet for the first three tool-only steps; the hidden note arrives after them.
    expect(contexts.slice(0, 3).every((text) => !text.includes(PROGRESS_NUDGE_TEXT))).toBe(true);
    expect(contexts.at(-1) ?? "").toContain(PROGRESS_NUDGE_TEXT);
    // Sent once per run, so the transcript holds exactly one copy at the end.
    expect(occurrences(contexts.at(-1) ?? "", PROGRESS_NUDGE_TEXT)).toBe(1);
  });

  it("CTX-01 stamps the owner's turn with local time and leaves the cached system prompt alone", async () => {
    registerFakeProvider();
    const contexts: TranscriptContext[] = [];
    const capture = (context: TranscriptContext) => {
      contexts.push(context);
      return fauxAssistantMessage("好");
    };
    setFakeProviderResponses([capture, capture]);
    const dataDir = newDataDir("pibot-scen-stamp-");
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo" });
    await session.prompt("第一句");
    await session.prompt("第二句");
    await session.dispose();

    const second = contexts[1];
    if (second === undefined) throw new Error("missing model context");
    expect(lastUserText(second)).toMatch(/^\[\d{4}-\d{2}-\d{2} 周[日一二三四五六] \d{2}:\d{2} · 用户私聊\]\n第二句$/);
    // The clock rides on the turn, so the (cacheable) leading system prompt must not change.
    expect(firstSystemText(second)).toBe(firstSystemText(contexts[0] as TranscriptContext));
    // The owner's own history shows the message without the model-only stamp.
    const rows = readHistory({ botId: "main", dataDir }).messages.filter((message) => message.role === "user");
    expect(rows.map((message) => message.text)).toEqual(["第一句", "第二句"]);
  });

  it("TLS-06 hands a failed tool's error to the model and still delivers an answer", async () => {
    registerFakeProvider();
    const contexts: string[] = [];
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("probe", {} as JsonObject, { id: "p1" })], { stopReason: "toolUse" }),
      (context: TranscriptContext) => {
        contexts.push(messagesOf(context));
        return fauxAssistantMessage("命令没跑通，我换个办法再试。");
      },
    ]);
    const dataDir = newDataDir("pibot-scen-tool-error-");
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [failingProbe] });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("跑一下");
    await session.dispose();

    // The failure reaches the model as a tool result instead of being swallowed.
    expect(contexts.at(-1) ?? "").toContain("远程主机连不上");
    const statuses = events.flatMap((event) =>
      event.type === "tool.update" && event.tool.id === "p1" ? [event.tool.status] : [],
    );
    expect(statuses.at(-1)).toBe("error");
    expect(
      events.some(
        (event) => event.type === "message.end" && event.message.role === "assistant" && event.message.text === "命令没跑通，我换个办法再试。",
      ),
    ).toBe(true);
    expect(readHistory({ botId: "main", dataDir }).messages.at(-1)?.text).toBe("命令没跑通，我换个办法再试。");
  });

  it("GRP-09 asks a room member once for its answer when the turn ended on its tools", async () => {
    const database = openDb(":memory:");
    databases.push(database);
    migrate(database);
    const dataDir = newDataDir("pibot-scen-room-nudge-");
    const members = new Map<string, DraftMember>();
    const runtime = createRoomRuntime({
      repo: new RoomsRepo(database),
      bots: {
        get(id) {
          if (id === "alice") return { id: "alice", name: "Alice" };
          if (id === "bob") return { id: "bob", name: "Bob" };
          return undefined;
        },
      },
      dataDir,
      broadcast: () => undefined,
      createMemberSession: async (_roomId, botId) => {
        // Bob hears the owner too (every new line wakes everyone) and has nothing to add.
        const member = new DraftMember(botId, (prompt) =>
          botId !== "alice"
            ? ["NO_REPLY"]
            : prompt.includes(ROOM_REPLY_NUDGE)
              ? ["结论在这里"]
              : ["先查一下\u0000tool"],
        );
        members.set(botId, member);
        return member;
      },
    });
    runtime.create({ id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice" });
    await runtime.send({ roomId: "team", text: "@Alice 查一下部署状态" });

    const alice = members.get("alice");
    expect(alice?.prompts).toHaveLength(2);
    expect(alice?.prompts[1]).toContain(ROOM_REPLY_NUDGE);
    const assistantRuns = runtime
      .history("team")
      .messages.filter((message) => message.role === "assistant" && message.text !== "")
      .map((message) => message.text);
    // The tool step keeps an empty assistant row of its own; only the answer carries text.
    expect(assistantRuns).toEqual(["结论在这里"]);
    expect(assistantRuns.join("")).not.toContain("先查一下");
  });
});

function lastUserText(context: TranscriptContext): string {
  for (let index = context.messages.length - 1; index >= 0; index -= 1) {
    const message = context.messages[index];
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  }
  return "";
}

function firstSystemText(context: TranscriptContext): string {
  const first = context.messages[0];
  if (first === undefined || first.role !== "system") return "";
  return typeof first.content === "string"
    ? first.content
    : first.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

describe("room behaviours: caps", () => {
  it("GRP-07 keeps at most three posts from one room turn", async () => {
    const database = openDb(":memory:");
    databases.push(database);
    migrate(database);
    const runtime = createRoomRuntime({
      repo: new RoomsRepo(database),
      bots: {
        get(id) {
          if (id === "alice") return { id: "alice", name: "Alice" };
          if (id === "bob") return { id: "bob", name: "Bob" };
          return undefined;
        },
      },
      dataDir: newDataDir("pibot-scen-room-cap-"),
      broadcast: () => undefined,
      createMemberSession: async (_roomId, botId) =>
        new DraftMember(botId, () => (botId === "alice" ? ["一", "二", "三", "四"] : ["NO_REPLY"])),
    });
    runtime.create({ id: "team", name: "协作", memberIds: ["alice", "bob"], adminId: "alice" });
    await runtime.send({ roomId: "team", text: "@Alice 说说看" });

    const posted = runtime
      .history("team")
      .messages.filter((message) => message.role === "assistant")
      .map((message) => message.text);
    expect(posted).toEqual(["一", "二", "三"]);
  });
});
