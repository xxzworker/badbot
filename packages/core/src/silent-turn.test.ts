import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it } from "vitest";
import {
  attachBotSession,
  LENGTH_LIMIT_NOTE,
  NO_REPLY_NOTE,
  type PiSessionLike,
} from "./session-runtime.js";
import { SESSION_NOTICE_CUSTOM_TYPE } from "./history.js";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { readHistory } from "./history.js";
import { JOB_DONE_PREFIX } from "./wakeup-format.js";

/**
 * What the owner is told when a private turn ends without a word. The notes reuse the system-row
 * path (`pibot.notice`), so history shows the same line after a reload.
 */

class FakePi implements PiSessionLike {
  streaming = false;
  readonly entries: Array<{ customType: string; data?: unknown }> = [];
  readonly sessionManager = {
    appendCustomEntry: (customType: string, data?: unknown): string => {
      this.entries.push({ customType, ...(data !== undefined ? { data } : {}) });
      return `entry-${String(this.entries.length)}`;
    },
  };
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private releases: Array<() => void> = [];

  get isStreaming(): boolean {
    return this.streaming;
  }

  emit(event: AgentSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(): Promise<void> {
    this.streaming = true;
    await new Promise<void>((resolve) => this.releases.push(resolve));
    this.streaming = false;
  }

  finish(): void {
    this.releases.shift()?.();
  }

  async steer(): Promise<void> {
    return undefined;
  }

  async followUp(): Promise<void> {
    return undefined;
  }

  async abort(): Promise<void> {
    this.streaming = false;
  }

  async compact(): Promise<void> {
    return undefined;
  }

  getContextUsage() {
    return { tokens: 100, contextWindow: 1000, percent: 10 };
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.listeners.clear();
  }
}

function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  timestamp = 1_000,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp,
  };
}

const emptyReply = (stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage =>
  assistantMessage([{ type: "text", text: "" }], stopReason);

const toolCallReply = (toolCallId = "c1", stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage =>
  assistantMessage([{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "sleep 60" } }], stopReason);

const textReply = (text: string): AssistantMessage => assistantMessage([{ type: "text", text }], "stop");

const userMessage = (text: string): UserMessage => ({ role: "user", content: text, timestamp: 1_000 });

function systemTexts(events: ServerEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "message.end" && event.message.role === "system" ? [event.message.text] : [],
  );
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** One private turn: the model asks for a tool, the tool starts, then the turn settles. */
async function privateTurn(pi: FakePi, final: AssistantMessage, finishesTool: boolean): Promise<void> {
  pi.emit({ type: "agent_start" });
  pi.emit({ type: "message_end", message: toolCallReply() });
  pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 60" } });
  if (finishesTool) {
    pi.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false });
  }
  pi.emit({ type: "message_end", message: final });
  pi.emit({ type: "agent_settled", aborted: false });
  await flushMicrotasks();
}

describe("silent private turns", () => {
  it("says the reply was cut at the model's length limit", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: assistantMessage([{ type: "text", text: "先看第一点" }], "length") });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();

    expect(systemTexts(events)).toEqual([LENGTH_LIMIT_NOTE]);
    expect(pi.entries).toContainEqual(
      expect.objectContaining({ customType: SESSION_NOTICE_CUSTOM_TYPE, data: { text: LENGTH_LIMIT_NOTE } }),
    );
    await session.dispose();
  });

  it("keeps a normal stop with empty text silent", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: emptyReply() });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();

    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("keeps a finished-tool turn with empty text silent", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await privateTurn(pi, emptyReply(), true);

    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("says nothing extra when the turn did answer", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await privateTurn(pi, textReply("机器已经重启"), false);

    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("does not talk over a card the owner already saw", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: toolCallReply() });
    pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "ask_user", args: { question: "选哪个" } });
    pi.emit({ type: "message_end", message: emptyReply() });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();

    expect(events.some((event) => event.type === "tool.update")).toBe(true);
    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("stays quiet in a job run", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: userMessage(`${JOB_DONE_PREFIX}备份完成`) });
    pi.emit({ type: "message_end", message: toolCallReply() });
    pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 60" } });
    pi.emit({ type: "message_end", message: emptyReply() });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();

    // Only the job's own line; a job run never owes the owner a reply note.
    expect(systemTexts(events)).toEqual(["后台任务「备份完成」已完成（成功）"]);
    await session.dispose();
  });

  it("stays quiet in a group turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    const turn = session.prompt("[群聊消息 · 用户]\n在吗", { roomId: "team" });
    await flushMicrotasks();
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: toolCallReply() });
    pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 60" } });
    pi.emit({ type: "message_end", message: emptyReply() });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();
    pi.finish();
    await turn;

    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("leaves the tool-loop notice as the only thing the owner reads", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: toolCallReply("c0") });
    for (let index = 0; index < 6; index += 1) {
      pi.emit({ type: "tool_execution_start", toolCallId: "c0", toolName: "bash", args: { command: "pnpm test" } });
    }
    await flushMicrotasks();
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();

    expect(systemTexts(events)).toEqual([
      "同一个工具（bash）连续 6 次使用了相同参数，已自动停止。可以换个说法再试。",
    ]);
    await session.dispose();
  });
});

/** The owner wrote; the turn below is everything pi did for it. */
function ownerMessage(pi: FakePi, text = "帮我看看部署"): void {
  pi.emit({ type: "message_start", message: userMessage(text) });
  pi.emit({ type: "message_end", message: userMessage(text) });
}

describe("an owner message that got no answer", () => {
  async function ownerTurn(steps: (pi: FakePi) => void): Promise<string[]> {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    ownerMessage(pi);
    steps(pi);
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();
    await session.dispose();
    return systemTexts(events);
  }

  it("says so when the run ends on an empty message", async () => {
    expect(await ownerTurn((pi) => pi.emit({ type: "message_end", message: emptyReply() }))).toEqual([NO_REPLY_NOTE]);
  });

  it("says so when tools ran and the last word was NO_REPLY", async () => {
    const texts = await ownerTurn((pi) => {
      pi.emit({ type: "message_end", message: toolCallReply() });
      pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
      pi.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false });
      pi.emit({ type: "message_end", message: textReply("NO_REPLY") });
    });
    expect(texts).toEqual([NO_REPLY_NOTE]);
  });

  it("writes the note to the transcript so a reload still shows it", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    pi.emit({ type: "agent_start" });
    ownerMessage(pi);
    pi.emit({ type: "message_end", message: emptyReply() });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();
    await session.dispose();
    expect(pi.entries).toContainEqual(
      expect.objectContaining({ customType: SESSION_NOTICE_CUSTOM_TYPE, data: { text: NO_REPLY_NOTE } }),
    );
  });

  it("stays quiet when the bot answered", async () => {
    expect(await ownerTurn((pi) => pi.emit({ type: "message_end", message: textReply("已经部署好了") }))).toEqual([]);
  });

  it("stays quiet when a reaction was the answer", async () => {
    const texts = await ownerTurn((pi) => {
      pi.emit({ type: "message_end", message: toolCallReply() });
      pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "react", args: { emoji: "👍" } });
      pi.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "react", result: {}, isError: false });
      pi.emit({ type: "message_end", message: textReply("NO_REPLY") });
    });
    expect(texts).toEqual([]);
  });

  it("stays quiet when the work went to the background", async () => {
    const texts = await ownerTurn((pi) => {
      pi.emit({ type: "message_end", message: toolCallReply() });
      pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "pnpm build", background: true } });
      pi.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false });
      pi.emit({ type: "message_end", message: emptyReply() });
    });
    expect(texts).toEqual([]);
  });

  it("stays quiet for another bot's message", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    ownerMessage(pi, "[来自 小助手 的消息] 收到");
    pi.emit({ type: "message_end", message: textReply("NO_REPLY") });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();
    await session.dispose();
    expect(systemTexts(events)).toEqual([]);
  });

  it("stays quiet when the owner stopped the turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    pi.emit({ type: "agent_start" });
    ownerMessage(pi);
    pi.emit({ type: "message_end", message: emptyReply("aborted") });
    pi.emit({ type: "agent_settled", aborted: true });
    await flushMicrotasks();
    await session.dispose();
    expect(systemTexts(events)).toEqual([]);
  });

  it("says so before a queued job takes the run, and only once", async () => {
    const texts = await ownerTurn((pi) => {
      pi.emit({ type: "message_end", message: emptyReply() });
      pi.emit({ type: "message_start", message: userMessage(`${JOB_DONE_PREFIX}备份完成`) });
      pi.emit({ type: "message_end", message: userMessage(`${JOB_DONE_PREFIX}备份完成`) });
      pi.emit({ type: "message_end", message: textReply("NO_REPLY") });
    });
    expect(texts).toEqual([NO_REPLY_NOTE, "后台任务「备份完成」已完成（成功）"]);
  });
});

describe("the length note in a real session", () => {
  it("is written to the transcript and read back as the last thing the owner sees", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-length-note-"));
    try {
      setFakeProviderResponses([fauxAssistantMessage("先看第一点", { stopReason: "length" })]);
      const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo" });
      const events: ServerEvent[] = [];
      session.subscribe((event) => events.push(event));
      await session.prompt("讲讲");
      await session.dispose();

      expect(systemTexts(events)).toEqual([LENGTH_LIMIT_NOTE]);
      expect(readHistory({ botId: "main", dataDir }).messages.at(-1)).toMatchObject({
        role: "system",
        text: LENGTH_LIMIT_NOTE,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);
});
