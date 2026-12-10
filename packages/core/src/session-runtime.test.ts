import { messageIdentityOf } from "./message-identity.js";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ImageContent, UserMessage } from "@earendil-works/pi-ai";
import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { applyTimeStamp, STEER_PREFIX } from "./steer.js";
import { SessionBusyError } from "./session-busy.js";
import {
  attachBotSession,
  COMPACTING_SHOWN_AFTER_MS,
  MAX_STEPS_PER_RUN,
  OPENER_TEXT,
  PROGRESS_NUDGE_JOB_STEPS,
  PROGRESS_NUDGE_JOB_TEXT,
  PROGRESS_NUDGE_MAX_MID,
  PROGRESS_NUDGE_MID_MS,
  PROGRESS_NUDGE_MID_STEPS,
  PROGRESS_NUDGE_MID_TEXT,
  PROGRESS_NUDGE_OPENING_MS,
  PROGRESS_NUDGE_STEER_STEPS,
  PROGRESS_NUDGE_STEER_TEXT,
  PROGRESS_NUDGE_STEPS,
  PROGRESS_NUDGE_TEXT,
  STEER_MERGE_MS,
  STEP_LIMIT_NOTE,
  type PiSessionLike,
} from "./session-runtime.js";
import { ASK_FOLLOWUP_PREFIX } from "./follow-up.js";
import { formatExternalEvent, JOB_DONE_PREFIX, JOB_QUIET_PREFIX, JOB_ROUTINE_PREFIX, WAKEUP_FOLLOWUP_PREFIX } from "./wakeup-format.js";
import { OPENER_CUSTOM_TYPE, USER_ATTACHMENTS_CUSTOM_TYPE } from "./history.js";
import { roomTurnFor } from "./rooms/turn-context.js";
import { UNARMED_PROMISE_CUSTOM_TYPE, UNARMED_PROMISE_NOTE } from "./later-promise.js";
import { isRoomPromptText } from "./rooms/prompt.js";
import { NARRATE_AFTER_MS } from "./activity.js";

class FakePi implements PiSessionLike {
  streaming = false;
  prompts: string[] = [];
  steers: string[] = [];
  followUps: string[] = [];
  compactCalls = 0;
  compactHold: Promise<void> | undefined;
  abortCalls = 0;
  custom: Array<{
    customType: string;
    content: string | Array<{ type: "text"; text: string } | ImageContent>;
    display?: boolean;
    triggerTurn?: boolean;
  }> = [];
  usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined = {
    tokens: 100,
    contextWindow: 1000,
    percent: 10,
  };
  readonly entries: Array<{ customType: string; data?: unknown }> = [];
  branch: Array<{ type: string; id: string; message?: unknown }> = [];
  readonly edits: Array<{ targetId: string; replacement: null }> = [];
  readonly sessionManager = {
    appendCustomEntry: (customType: string, data?: unknown): string => {
      this.entries.push({ customType, ...(data !== undefined ? { data } : {}) });
      return `entry-${String(this.entries.length)}`;
    },
    getBranch: () => this.branch,
    appendContextEdit: (targetId: string, replacement: null): string => {
      this.edits.push({ targetId, replacement });
      return `edit-${String(this.edits.length)}`;
    },
  };
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

  get isStreaming(): boolean {
    return this.streaming;
  }

  emit(event: AgentSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
  }

  async steer(text: string): Promise<void> {
    this.steers.push(text);
  }

  async followUp(text: string): Promise<void> {
    this.followUps.push(text);
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    this.streaming = false;
  }

  async compact(): Promise<void> {
    this.compactCalls += 1;
    this.emit({ type: "compaction_start", reason: "manual" });
    if (this.compactHold !== undefined) await this.compactHold;
    this.emit({
      type: "compaction_end",
      reason: "manual",
      result: { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 1000 },
      aborted: false,
      willRetry: false,
    });
  }

  getContextUsage() {
    return this.usage;
  }

  async sendCustomMessage(
    message: {
      customType: string;
      content: string | Array<{ type: "text"; text: string } | ImageContent>;
      display: boolean;
    },
    options?: { triggerTurn?: boolean },
  ): Promise<void> {
    this.custom.push({
      customType: message.customType,
      content: message.content,
      display: message.display,
      ...(options?.triggerTurn !== undefined ? { triggerTurn: options.triggerTurn } : {}),
    });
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

function assistant(text: string, timestamp = 1_000): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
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
    stopReason: "stop",
    timestamp,
  };
}

function user(text: string, timestamp = 1_000): UserMessage {
  return { role: "user", content: text, timestamp };
}

function assistantToolCall(toolCallId: string, timestamp = 1_000): AssistantMessage {
  return {
    ...assistant("", timestamp),
    content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "pnpm test" } }],
  };
}

function collect(session: ReturnType<typeof attachBotSession>): ServerEvent[] {
  const events: ServerEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

function toolStart(toolName: string, args: unknown, toolCallId = "c1"): AgentSessionEvent {
  return { type: "tool_execution_start", toolCallId, toolName, args };
}

function systemTexts(events: ServerEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type === "message.end" && event.message.role === "system") return [event.message.text];
    return [];
  });
}

const LOOP_GUARD_NOTICE =
  "同一个工具（bash）连续 6 次使用了相同参数，已自动停止。可以换个说法再试。";

/** Each prompt runs until finish() is called, like a real agent run. */
class HoldingPi extends FakePi {
  private readonly releases: Array<() => void> = [];
  override async prompt(text: string): Promise<void> {
    await super.prompt(text);
    this.streaming = true;
    await new Promise<void>((resolve) => this.releases.push(resolve));
    this.streaming = false;
  }
  finish(): void {
    this.releases.shift()?.();
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("owner waiting", () => {
  it("is true only while pi still holds a steer for the running tools", async () => {
    const held: string[] = [];
    const pi = Object.assign(new FakePi(), { getSteeringMessages: () => held });
    const session = attachBotSession({ botId: "main", session: pi });
    expect(session.ownerWaiting?.()).toBe(false);
    held.push("用户插话");
    expect(session.ownerWaiting?.()).toBe(true);
    held.length = 0;
    expect(session.ownerWaiting?.()).toBe(false);
    await session.dispose();
  });
});

describe("tool loop guard", () => {
  it("aborts once and shows one system notice after six identical calls", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 5, newId: () => "n1" });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < 6; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `c${String(index)}`));
    }
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(1);
    expect(systemTexts(events)).toEqual([LOOP_GUARD_NOTICE]);
    await session.dispose();
  });

  it("closes tool cards still running when the guard aborts", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < 6; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `c${String(index)}`));
    }
    await flushMicrotasks();
    const lastStatus = new Map<string, string>();
    for (const event of events) {
      if (event.type === "tool.update") lastStatus.set(event.tool.id, event.tool.status);
    }
    expect(lastStatus.size).toBe(6);
    expect([...lastStatus.values()].every((status) => status === "cancelled")).toBe(true);
    await session.dispose();
  });

  it("does not abort when the sixth call uses different args", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < 5; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `c${String(index)}`));
    }
    pi.emit(toolStart("bash", { command: "pnpm typecheck" }, "c5"));
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(0);
    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("never trips when a different call breaks the streak", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < 5; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `c${String(index)}`));
    }
    pi.emit(toolStart("read", { path: "a.ts" }, "c5"));
    for (let index = 0; index < 5; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `d${String(index)}`));
    }
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(0);
    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("does not carry the streak across turns", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < 5; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `c${String(index)}`));
    }
    pi.emit({ type: "agent_settled", aborted: false });
    pi.emit({ type: "agent_start" });
    pi.emit(toolStart("bash", { command: "pnpm test" }, "c5"));
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(0);
    expect(systemTexts(events)).toEqual([]);
    await session.dispose();
  });

  it("ignores object key order when comparing args", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    pi.emit(toolStart("bash", { command: "pnpm test", cwd: { path: "/a", depth: 2 } }, "c0"));
    pi.emit(toolStart("bash", { cwd: { depth: 2, path: "/a" }, command: "pnpm test" }, "c1"));
    pi.emit(toolStart("bash", { command: "pnpm test", cwd: { path: "/a", depth: 2 } }, "c2"));
    pi.emit(toolStart("bash", { cwd: { depth: 2, path: "/a" }, command: "pnpm test" }, "c3"));
    pi.emit(toolStart("bash", { command: "pnpm test", cwd: { path: "/a", depth: 2 } }, "c4"));
    pi.emit(toolStart("bash", { cwd: { depth: 2, path: "/a" }, command: "pnpm test" }, "c5"));
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(1);
    expect(systemTexts(events)).toEqual([LOOP_GUARD_NOTICE]);
    await session.dispose();
  });

  it("ends the run as error", async () => {
    const pi = new FakePi();
    const logs: Array<{ fields: Record<string, unknown>; msg: string }> = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      log: { info: (fields, msg) => logs.push({ fields, msg }) },
    });
    await session.prompt("修一下");
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < 6; index += 1) {
      pi.emit(toolStart("bash", { command: "pnpm test" }, `c${String(index)}`));
    }
    await flushMicrotasks();
    const finished = logs.find((log) => log.msg === "run.finished");
    expect(finished?.fields["outcome"]).toBe("error");
    await session.dispose();
  });
});

describe("step limit", () => {
  it("stops at the limit and ends the transcript with the unfinished note", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < MAX_STEPS_PER_RUN; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`c${String(index)}`) });
    }
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(1);
    const assistantTexts = events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
    );
    expect(assistantTexts.filter((text) => text === STEP_LIMIT_NOTE)).toHaveLength(1);
    expect(assistantTexts.at(-1)).toBe(STEP_LIMIT_NOTE);
    expect(pi.entries).toContainEqual({
      customType: "pibot.step_limit",
      data: { text: STEP_LIMIT_NOTE },
    });
    await session.dispose();
  });

  it("lets a final text answer through at the limit instead of adding a note", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < MAX_STEPS_PER_RUN - 1; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`c${String(index)}`) });
    }
    pi.emit({ type: "message_end", message: assistant("做完了") });
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(0);
    expect(systemTexts(events)).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === "message.end" &&
          event.message.role === "assistant" &&
          event.message.text === STEP_LIMIT_NOTE,
      ),
    ).toBe(false);
    await session.dispose();
  });

  it("counts steps per agent run", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < MAX_STEPS_PER_RUN - 1; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`a${String(index)}`) });
    }
    pi.emit({ type: "agent_settled", aborted: false });
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < MAX_STEPS_PER_RUN - 1; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`b${String(index)}`) });
    }
    await flushMicrotasks();
    expect(pi.abortCalls).toBe(0);
    await session.dispose();
  });
});

describe("progress nudge", () => {
  function nudges(pi: FakePi) {
    return pi.custom.filter((message) => message.customType === "progress_reminder");
  }

  it("reminds once, hidden, when a private run opens with only tool calls", () => {
    const pi = new FakePi();
    let clock = 1_000;
    const session = attachBotSession({ botId: "main", session: pi, now: () => clock });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user("帮我查一下") });
    for (let index = 0; index < PROGRESS_NUDGE_STEPS * 3; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`c${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([
      { customType: "progress_reminder", content: PROGRESS_NUDGE_TEXT, display: false, triggerTurn: false },
    ]);
    void session.dispose();
  });

  it("triggers the opening nudge on elapsed silence after at least one tool step", () => {
    const pi = new FakePi();
    let clock = 1_000;
    const session = attachBotSession({ botId: "main", session: pi, now: () => clock });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user("帮我查一下") });
    clock += PROGRESS_NUDGE_OPENING_MS;
    pi.emit({ type: "message_end", message: assistantToolCall("slow-1") });
    expect(nudges(pi)).toEqual([
      { customType: "progress_reminder", content: PROGRESS_NUDGE_TEXT, display: false, triggerTurn: false },
    ]);
    void session.dispose();
  });

  it("nudges mid-run after speaking once both step and time thresholds are met, up to the cap", () => {
    const pi = new FakePi();
    let clock = 1_000;
    const session = attachBotSession({ botId: "main", session: pi, now: () => clock });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user("帮我查一下") });
    pi.emit({
      type: "message_end",
      message: { ...assistantToolCall("c0"), content: [{ type: "text", text: "我先看看日志。" }, ...assistantToolCall("c0").content] },
    });
    // Many tool steps without enough elapsed time: no mid-run nudge yet.
    for (let index = 0; index < PROGRESS_NUDGE_MID_STEPS + 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`fast-${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([]);

    // Advance past the mid-run silence threshold: fires once, then requires another full window.
    for (let round = 0; round < PROGRESS_NUDGE_MAX_MID + 2; round += 1) {
      clock += PROGRESS_NUDGE_MID_MS;
      for (let step = 0; step < PROGRESS_NUDGE_MID_STEPS; step += 1) {
        pi.emit({ type: "message_end", message: assistantToolCall(`r${String(round)}-s${String(step)}`) });
      }
    }
    expect(nudges(pi)).toHaveLength(PROGRESS_NUDGE_MAX_MID);
    expect(nudges(pi).every((item) => item.content === PROGRESS_NUDGE_MID_TEXT)).toBe(true);
    void session.dispose();
  });

  it("nudges user-awaited job wakeups after 2 tool steps unless message_user was called, and keeps routines silent", () => {
    const pi = new FakePi();
    let clock = 1_000;
    const session = attachBotSession({ botId: "main", session: pi, now: () => clock });

    // [JOB:done] with timestamp: plain text in a tool step is buffered by rewriteForWakeup and does not count.
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(applyTimeStamp(`${JOB_DONE_PREFIX}构建 结束（成功，用时 2 分钟）`, clock)) });
    pi.emit({
      type: "message_end",
      message: { ...assistantToolCall("j0"), content: [{ type: "text", text: "我先核对一下日志" }, ...assistantToolCall("j0").content] },
    });
    expect(nudges(pi)).toEqual([]);
    for (let index = 1; index < PROGRESS_NUDGE_JOB_STEPS + 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`j${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([
      { customType: "progress_reminder", content: PROGRESS_NUDGE_JOB_TEXT, display: false, triggerTurn: false },
    ]);

    // [JOB:quiet] where the bot calls message_user first: no job-opening nudge.
    pi.custom.length = 0;
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(applyTimeStamp(`${JOB_QUIET_PREFIX}构建（j1）已经 5 分钟没有新输出`, clock)) });
    pi.emit({
      type: "message_end",
      message: { ...assistantToolCall("say-1"), content: [{ type: "toolCall", id: "say-1", name: "message_user", arguments: { text: "还在核对" } }] },
    });
    for (let index = 0; index < PROGRESS_NUDGE_JOB_STEPS + 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`q${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([]);

    // [JOB:routine] and [WAKEUP]: stay completely silent.
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(applyTimeStamp(`${JOB_ROUTINE_PREFIX}定时任务「巡检」结束（完成）`, clock)) });
    for (let index = 0; index < PROGRESS_NUDGE_STEPS * 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`rt-${String(index)}`) });
    }
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(applyTimeStamp(`${WAKEUP_FOLLOWUP_PREFIX}到点了`, clock)) });
    for (let index = 0; index < PROGRESS_NUDGE_STEPS * 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`wk-${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([]);
    void session.dispose();
  });

  it("nudges after 1 tool-only step following a user steer", () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user("先查一下") });
    pi.emit({
      type: "message_end",
      message: { ...assistantToolCall("c0"), content: [{ type: "text", text: "好的，我先查。" }, ...assistantToolCall("c0").content] },
    });
    pi.emit({ type: "message_start", message: user(`${STEER_PREFIX}${applyTimeStamp("顺便看看测试", 1, "用户私聊")}`) });
    for (let index = 0; index < PROGRESS_NUDGE_STEER_STEPS + 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`s${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([
      { customType: "progress_reminder", content: PROGRESS_NUDGE_STEER_TEXT, display: false, triggerTurn: false },
    ]);
    void session.dispose();
  });

  it("does not fire below the threshold on interactive turns", () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user("帮我查一下") });
    for (let index = 0; index < PROGRESS_NUDGE_STEPS - 1; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`a${String(index)}`) });
    }
    pi.emit({ type: "message_end", message: assistant("查到了") });
    expect(nudges(pi)).toEqual([]);
    void session.dispose();
  });

  it("skips group-chat sessions", () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, runTrigger: "room" });
    pi.emit({ type: "agent_start" });
    for (let index = 0; index < PROGRESS_NUDGE_STEPS * 2; index += 1) {
      pi.emit({ type: "message_end", message: assistantToolCall(`c${String(index)}`) });
    }
    expect(nudges(pi)).toEqual([]);
    void session.dispose();
  });
});

describe("unarmed promise check", () => {
  const PROMISE = "已给 claude 发了 /compact。等它压完，我就把审查要求发过去。";

  function checks(pi: FakePi) {
    return pi.custom.filter((message) => message.customType === UNARMED_PROMISE_CUSTOM_TYPE);
  }

  function runEndingWith(pi: FakePi, reply: string, before: AgentSessionEvent[] = [], prompt = "让 claude 压缩一下再审查"): void {
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(prompt) });
    for (const event of before) pi.emit(event);
    pi.emit({ type: "message_end", message: assistant(reply) });
  }

  it("asks for one more step, hidden, when a private reply promises a later step with nothing armed", () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, hasOpenWork: () => false });
    runEndingWith(pi, PROMISE);
    expect(checks(pi)).toEqual([
      { customType: UNARMED_PROMISE_CUSTOM_TYPE, content: UNARMED_PROMISE_NOTE, display: false, triggerTurn: true },
    ]);
    // The extra step may promise again; the run still ends instead of looping.
    pi.emit({ type: "message_end", message: assistant(PROMISE) });
    expect(checks(pi)).toHaveLength(1);
    void session.dispose();
  });

  it("checks every run again", () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    runEndingWith(pi, PROMISE);
    pi.emit({ type: "agent_settled", aborted: false });
    runEndingWith(pi, PROMISE);
    expect(checks(pi)).toHaveLength(2);
    void session.dispose();
  });

  it("stays quiet when a background job, a timer or an ask from this run will wake the bot", () => {
    const armed: AgentSessionEvent[][] = [
      [toolStart("ssh", { host: "dev-box", command: "tmux wait-for claude-done", background: true })],
      [toolStart("ask_bot", { bot: "reviewer", question: "看一下" })],
      [
        toolStart("update_routine", { action: "create", prompt: "查 claude 压完没有", in: "10m" }, "r1"),
        { type: "tool_execution_end", toolCallId: "r1", toolName: "update_routine", result: { content: [] }, isError: false },
      ],
    ];
    for (const before of armed) {
      const pi = new FakePi();
      const session = attachBotSession({ botId: "main", session: pi });
      runEndingWith(pi, PROMISE, before);
      expect(checks(pi)).toEqual([]);
      void session.dispose();
    }
  });

  it("still asks when the timer call failed or only listed timers", () => {
    for (const [action, isError] of [["create", true], ["list", false]] as const) {
      const pi = new FakePi();
      const session = attachBotSession({ botId: "main", session: pi });
      runEndingWith(pi, PROMISE, [
        toolStart("update_routine", { action }, "r1"),
        { type: "tool_execution_end", toolCallId: "r1", toolName: "update_routine", result: { content: [] }, isError },
      ]);
      expect(checks(pi)).toHaveLength(1);
      void session.dispose();
    }
  });

  it("stays quiet when a job or ask from an earlier run is still open", () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, hasOpenWork: () => true });
    runEndingWith(pi, PROMISE);
    expect(checks(pi)).toEqual([]);
    void session.dispose();
  });

  it("leaves finished answers, waits on the owner, rooms and job wakes alone", () => {
    const cases: Array<{ reply: string; prompt?: string; runTrigger?: "room" }> = [
      { reply: "压缩已完成，审查要求也发过去了。" },
      { reply: "等你确认后我再动手改。" },
      { reply: PROMISE, runTrigger: "room" },
      { reply: PROMISE, prompt: `${JOB_DONE_PREFIX}压缩 claude 上下文 结束` },
    ];
    for (const item of cases) {
      const pi = new FakePi();
      const session = attachBotSession({ botId: "main", session: pi, ...(item.runTrigger === undefined ? {} : { runTrigger: item.runTrigger }) });
      runEndingWith(pi, item.reply, [], item.prompt);
      expect(checks(pi)).toEqual([]);
      void session.dispose();
    }
  });
});

describe("attachBotSession", () => {
  it.each([false, true])("stops thinking narration when disposed (request started=%s)", async (started) => {
    vi.useFakeTimers();
    try {
      const pi = new FakePi();
      const summarize = vi.fn(async (_reasoning: string, signal: AbortSignal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return undefined;
      });
      const session = attachBotSession({ botId: "main", session: pi, summarizeThinking: summarize });
      pi.emit({ type: "agent_start" });
      pi.emit({ type: "message_update", message: assistant(""), assistantMessageEvent: {
        type: "thinking_delta", contentIndex: 0, delta: "核对配置", partial: assistant(""),
      } });
      if (started) await vi.advanceTimersByTimeAsync(NARRATE_AFTER_MS);
      await session.dispose();
      await vi.advanceTimersByTimeAsync(NARRATE_AFTER_MS * 2);
      expect(summarize).toHaveBeenCalledTimes(started ? 1 : 0);
      if (started) expect(summarize.mock.calls[0]?.[1].aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start the model when stopped during prompt preparation", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const off = session.subscribe((event) => {
      if (event.type === "bot.activity" && event.activity?.kind === "received") void session.abort();
    });
    await expect(session.prompt("停止前的消息")).rejects.toMatchObject({ name: "AbortError" });
    expect(pi.prompts).toEqual([]);
    expect(session.getActivity()).toBeNull();
    off();
    await session.prompt("重新开始");
    expect(pi.prompts).toHaveLength(1);
    await session.dispose();
  });

  it("does not start the model when disposed during prompt preparation", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    session.subscribe((event) => {
      if (event.type === "bot.activity" && event.activity?.kind === "received") void session.dispose();
    });
    await session.prompt("关闭前的消息");
    expect(pi.prompts).toEqual([]);
  });

  it("holds the busy flag and defers compaction throughout prompt preparation", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    let busy: boolean | undefined;
    let callsDuringPrep: number | undefined;
    let compacted: Promise<void> | undefined;
    session.subscribe((event) => {
      if (event.type !== "bot.activity" || event.activity?.kind !== "received") return;
      busy = session.isRunning;
      compacted = session.compact();
      callsDuringPrep = pi.compactCalls;
    });
    await session.prompt("准备中的消息");
    expect(busy).toBe(true);
    expect(callsDuringPrep).toBe(0);
    await compacted;
    expect(pi.compactCalls).toBe(1);
    expect(pi.prompts).toHaveLength(1);
    await session.dispose();
  });

  it("emits plan.update from a successful update_plan tool and restores getPlan", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 5, newId: () => "m1" });
    const events = collect(session);
    const items = [
      { text: "查", status: "done" as const },
      { text: "修", status: "in_progress" as const },
    ];
    pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "update_plan", args: { items } });
    pi.emit({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "update_plan",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    expect(session.getPlan()).toEqual([
      { id: "1", text: "查", status: "completed" },
      { id: "2", text: "修", status: "in_progress" },
    ]);
    expect(events.some((event) => event.type === "plan.update")).toBe(true);
    await session.dispose();
  });

  it("leaveNote persists a hidden custom message without starting a turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, newId: () => "n1", now: () => 9 });
    const events = collect(session);
    await session.leaveNote?.("[来自 Alice 的消息]\n谢谢");
    expect(pi.custom).toEqual([
      {
        customType: "pibot.ask_note",
        content: "[来自 Alice 的消息]\n谢谢",
        display: false,
        triggerTurn: false,
      },
    ]);
    expect(pi.prompts).toEqual([]);
    expect(pi.followUps).toEqual([]);
    expect(events.filter((event) => event.type === "message.start" || event.type === "message.end")).toEqual(
      [],
    );
    await session.dispose();
  });

  it("keeps images in a hidden note for the next turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 9 });
    const cat: ImageContent = { type: "image", data: "CAT", mimeType: "image/png" };
    await session.leaveNote?.("[来自 Alice 的消息]\n看图", { images: [cat] });
    expect(pi.custom).toEqual([
      {
        customType: "pibot.ask_note",
        content: [{ type: "text", text: "[来自 Alice 的消息]\n看图" }, cat],
        display: false,
        triggerTurn: false,
      },
    ]);
    expect(pi.prompts).toEqual([]);
    await session.dispose();
  });

  it("merges update_plan items by id onto the current plan", async () => {
    const pi = new FakePi();
    const session = attachBotSession({
      botId: "main",
      session: pi,
      now: () => 5,
      newId: () => "m1",
      initialPlan: [
        { id: "a", text: "查", status: "completed" },
        { id: "b", text: "修", status: "in_progress" },
      ],
    });
    pi.emit({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "update_plan",
      args: {
        items: [
          { id: "b", text: "修", status: "completed" },
          { id: "c", text: "发", status: "in_progress" },
        ],
        merge: true,
      },
    });
    pi.emit({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "update_plan",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    expect(session.getPlan()).toEqual([
      { id: "a", text: "查", status: "completed" },
      { id: "b", text: "修", status: "completed" },
      { id: "c", text: "发", status: "in_progress" },
    ]);
    await session.dispose();
  });

  it("sends a finished plan out once and keeps no plan", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 5 });
    const events = collect(session);
    const items = [
      { id: "a", text: "查", status: "completed" as const },
      { id: "b", text: "修", status: "cancelled" as const },
    ];
    pi.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "update_plan", args: { items } });
    pi.emit({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "update_plan",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    expect(session.getPlan()).toEqual([]);
    expect(events.find((event) => event.type === "plan.update")).toMatchObject({ items });
    await session.dispose();
  });

  it("closes a plan the bot left untouched for three owner messages", async () => {
    const pi = new FakePi();
    vi.spyOn(pi, "prompt").mockImplementation(async (text) => { pi.emit({ type: "message_start", message: user(text) }); });
    const session = attachBotSession({
      botId: "main",
      session: pi,
      now: () => 5,
      initialPlan: [{ id: "a", text: "修", status: "in_progress" }],
    });
    const events = collect(session);
    await session.prompt("一");
    await session.prompt("二");
    expect(session.getPlan()).toHaveLength(1);
    await session.prompt("三");
    expect(session.getPlan()).toEqual([]);
    expect(events.filter((event) => event.type === "plan.update")).toEqual([
      { type: "plan.update", botId: "main", items: [], updatedAt: 5 },
    ]);
    await session.dispose();
  });

  it("does not abandon the owner's plan after three inbound bot messages", async () => {
    const pi = new FakePi();
    vi.spyOn(pi, "prompt").mockImplementation(async (text) => { pi.emit({ type: "message_start", message: user(text) }); });
    const session = attachBotSession({ botId: "main", session: pi, initialPlan: [{ id: "a", text: "修复", status: "in_progress" }] });
    for (let index = 0; index < 3; index += 1) await session.followUp(`[来自 队友 的消息] 进度 ${String(index)}`);
    expect(session.getPlan()).toHaveLength(1);
    await session.dispose();
  });

  it("counts delivered owner follow-ups when expiring an abandoned plan", async () => {
    const pi = new FakePi();
    pi.streaming = true;
    const session = attachBotSession({ botId: "main", session: pi, initialPlan: [{ id: "a", text: "修复", status: "in_progress" }] });
    for (const text of ["一", "二", "三"]) {
      await session.followUp(text);
      pi.emit({ type: "message_start", message: user(pi.followUps.at(-1) ?? "") });
    }
    expect(session.getPlan()).toEqual([]);
    await session.dispose();
  });

  it("reminds once about steps a run left in progress", async () => {
    const pi = new FakePi();
    const session = attachBotSession({
      botId: "main",
      session: pi,
      initialPlan: [
        { id: "a", text: "查", status: "completed" },
        { id: "b", text: "修 bug", status: "in_progress" },
      ],
    });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "agent_settled", aborted: false });
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "agent_settled", aborted: false });
    await flushMicrotasks();
    const reminders = pi.custom.filter((entry) => entry.customType === "plan_reminder");
    expect(reminders).toHaveLength(1);
    expect(JSON.stringify(reminders[0]?.content)).toContain("「修 bug」");
    expect(JSON.stringify(reminders[0]?.content)).not.toContain("「查」");
    expect(reminders[0]?.triggerTurn).toBe(false);
    await session.dispose();
  });

  it("notice emits and persists a system message without starting a turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, newId: () => "n1" });
    const events = collect(session);
    await session.notice?.("定时提醒没能送达：网络错误");
    const ended = events.find((event) => event.type === "message.end");
    expect(ended?.type === "message.end" && ended.message.role).toBe("system");
    expect(ended?.type === "message.end" && ended.message.text).toBe("定时提醒没能送达：网络错误");
    expect(pi.entries).toContainEqual({
      customType: "pibot.notice",
      data: { text: "定时提醒没能送达：网络错误" },
    });
    await session.dispose();
  });

  it("emits an activity sequence for a tool turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 9, newId: () => "m1" });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    pi.emit({
      type: "message_update",
      message: assistant(""),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "好", partial: assistant("") },
    } as AgentSessionEvent);
    pi.emit({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "pnpm test" },
    });
    pi.emit({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      result: { content: [] },
      isError: false,
    });
    pi.emit({ type: "agent_settled", aborted: false });
    const activities = events.filter((event) => event.type === "bot.activity");
    expect(activities.map((event) => (event.type === "bot.activity" ? event.activity?.kind : undefined))).toEqual([
      "thinking",
      "replying",
      "tool",
      "thinking",
      undefined,
    ]);
    await session.dispose();
  });

  it("prefixes steer for the model but never shows the marker on protocol events", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1, newId: () => "u1" });
    const events = collect(session);
    pi.streaming = true;
    vi.useFakeTimers();
    const steered = session.steer("改用 JWT");
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await steered;
    vi.useRealTimers();
    const sent = `${STEER_PREFIX}${applyTimeStamp("改用 JWT", 1, "用户私聊")}`;
    expect(pi.steers).toEqual([sent]);
    pi.emit({ type: "message_start", message: user(sent) });
    pi.emit({ type: "message_end", message: user(sent) });
    const texts = events.flatMap((event) => {
      if (event.type === "message.start" || event.type === "message.end") return [event.message.text];
      return [];
    });
    expect(texts.every((text) => !text.includes("用户插话"))).toBe(true);
    expect(texts).toContain("改用 JWT");
    await session.dispose();
  });

  it("shows a steer sent with images as the owner's text, not the media note the model saw", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1, newId: () => "u1" });
    const events = collect(session);
    pi.streaming = true;
    vi.useFakeTimers();
    const photos = [
      { kind: "image" as const, url: "/api/v1/media/a.png", name: "a.png", mimeType: "image/png" },
      { kind: "image" as const, url: "/api/v1/media/b.png", name: "b.png", mimeType: "image/png" },
    ];
    const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    const steered = session.steer("看看这两张", [image, image], photos);
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await steered;
    vi.useRealTimers();
    const sent = pi.steers[0] ?? "";
    // The model still gets the links, so it can hand the files on.
    expect(sent).toContain("[图片：/api/v1/media/a.png]");
    // pi echoes the text with its own image hints after the media note.
    const hint = "[Image: original 4000x3000, displayed at 2000x1500.]";
    const echo: UserMessage = {
      role: "user",
      content: [{ type: "text", text: `${sent}\n\n${hint}\n${hint}` }, image, image],
      timestamp: 1_000,
    };
    pi.emit({ type: "message_start", message: echo });
    pi.emit({ type: "message_end", message: echo });
    const shown = events.flatMap((event) =>
      (event.type === "message.start" || event.type === "message.end") && event.message.role === "user" ? [event.message] : [],
    );
    expect(shown).toHaveLength(2);
    for (const message of shown) {
      expect(message.text).toBe("看看这两张");
      expect(message.text).not.toContain("[图片：");
      expect(message.attachments).toEqual(photos);
    }
    await session.dispose();
  });

  it("keeps a hidden job reply hidden when the owner steers in while it streams", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const events = collect(session);
    pi.streaming = true;
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(`${JOB_DONE_PREFIX}备份完成`) });
    pi.emit({ type: "message_end", message: user(`${JOB_DONE_PREFIX}备份完成`) });
    pi.emit({ type: "message_start", message: assistant("") });
    vi.useFakeTimers();
    const steered = session.steer("在吗");
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await steered;
    vi.useRealTimers();
    // The job reply is still streaming: pi hands the steer over only after it ends.
    pi.emit({
      type: "message_update",
      message: assistant(""),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "NO_REPLY", partial: assistant("") },
    } as AgentSessionEvent);
    pi.emit({ type: "message_end", message: assistant("NO_REPLY") });

    expect(events.some((event) => event.type === "message.delta")).toBe(false);
    expect(
      events.some((event) => event.type === "message.end" && event.message.role === "assistant"),
    ).toBe(false);
    await session.dispose();
  });

  it("shows 正在压缩 only for a compaction still running after a moment", async () => {
    vi.useFakeTimers();
    try {
      const pi = new FakePi();
      const session = attachBotSession({ botId: "main", session: pi });
      const events: ServerEvent[] = [];
      session.subscribe((event) => events.push(event));
      const shown = (): boolean =>
        events.some((event) => event.type === "bot.activity" && event.activity?.kind === "compacting");
      const end: AgentSessionEvent = {
        type: "compaction_end",
        reason: "threshold",
        result: undefined,
        aborted: true,
        willRetry: false,
      };

      // Handed to the background, or a finished summary swapped in: it ends at once and shows nothing.
      pi.emit({ type: "compaction_start", reason: "threshold" });
      pi.emit(end);
      await vi.advanceTimersByTimeAsync(COMPACTING_SHOWN_AFTER_MS * 2);
      expect(shown()).toBe(false);

      pi.emit({ type: "compaction_start", reason: "threshold" });
      await vi.advanceTimersByTimeAsync(COMPACTING_SHOWN_AFTER_MS - 1);
      expect(shown()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(shown()).toBe(true);
      expect(session.getActivity()?.kind).toBe("compacting");
      pi.emit(end);
      expect(session.getActivity()).toBeNull();
      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues followUp until compaction finishes, then prompts", async () => {
    const pi = new FakePi();
    let release: (() => void) | undefined;
    pi.compactHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const compacting = session.compact();
    expect(session.compacting).toBe(true);
    const sent = session.followUp("压缩时发的");
    await Promise.resolve();
    expect(pi.prompts).toEqual([]);
    expect(pi.followUps).toEqual([]);
    release?.();
    await compacting;
    await sent;
    expect(session.compacting).toBe(false);
    expect(pi.prompts.some((text) => text.includes("压缩时发的"))).toBe(true);
    await session.dispose();
  });

  it("queues compact while a turn is running without aborting, and rejects while compacting", async () => {
    const pi = new FakePi();
    const requested: boolean[] = [];
    let promptEntered: () => void = () => undefined;
    let releasePrompt: (() => void) | undefined;
    const armPrompt = (): Promise<void> =>
      new Promise<void>((resolve) => {
        promptEntered = resolve;
      });
    pi.prompt = async (text: string) => {
      pi.prompts.push(text);
      pi.streaming = true;
      pi.emit({ type: "agent_start" });
      promptEntered();
      await new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      pi.streaming = false;
      pi.emit({ type: "agent_settled", aborted: false });
    };
    const session = attachBotSession({
      botId: "main",
      session: pi,
      setCompactRequested: (value) => requested.push(value),
    });

    let entered = armPrompt();
    const turn = session.prompt("长任务");
    await entered;
    expect(session.isRunning).toBe(true);

    // Request compact while busy: does not abort, sets threshold request flag.
    const busyCompact = session.compact();
    expect(pi.abortCalls).toBe(0);
    expect(requested).toEqual([true]);

    // Simulated boundary compaction during the running turn resolves busyCompact and clears flag.
    pi.emit({ type: "compaction_start", reason: "threshold" });
    expect(session.compacting).toBe(true);
    expect(requested).toEqual([true, false]);
    await expect(session.compact()).rejects.toBeInstanceOf(SessionBusyError);

    pi.emit({
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 1000 },
      aborted: false,
      willRetry: false,
    });
    await busyCompact;
    expect(session.compacting).toBe(false);

    releasePrompt?.();
    await turn;

    // Aborting while a busy-compact is pending clears the request and rejects the pending promise.
    entered = armPrompt();
    const turn2 = session.prompt("第二个任务");
    await entered;
    const pending2 = session.compact();
    const aborted = pending2.catch((error: unknown) => error);
    await session.abort();
    expect(requested.at(-1)).toBe(false);
    expect(await aborted).toBeInstanceOf(Error);
    releasePrompt?.();
    await turn2;
    await session.dispose();
  });

  it("re-injects the plan and one recall reminder after compaction", async () => {
    const pi = new FakePi();
    const session = attachBotSession({
      botId: "main",
      session: pi,
      now: () => 8,
      initialPlan: [{ id: "1", text: "修 bug", status: "in_progress" }],
    });
    const events = collect(session);
    await session.compact();
    expect(pi.custom).toHaveLength(1);
    expect(pi.custom[0]?.customType).toBe("compaction_reminder");
    expect(JSON.stringify(pi.custom[0]?.content)).toContain("修 bug");
    expect(JSON.stringify(pi.custom[0]?.content)).toContain("session_search");
    expect(events.some((event) => event.type === "context.compacted" && event.auto === false)).toBe(true);
    expect(events.some((event) => event.type === "context.compacted" && event.tokensBefore === 1000)).toBe(true);
    await session.dispose();
  });

  it("sends the recall reminder after compaction even with no plan", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    await session.compact();
    expect(pi.custom).toHaveLength(1);
    expect(pi.custom[0]?.customType).toBe("compaction_reminder");
    expect(JSON.stringify(pi.custom[0]?.content)).toContain("session_search");
    await session.dispose();
  });

  it("blanks a NO_REPLY answer outside the wakeup lane and swallows a punctuated one on a wakeup", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.prompt("[来自 助手B] 收到了吗");
    const quiet = assistant("NO_REPLY。");
    pi.emit({ type: "message_start", message: quiet });
    pi.emit({ type: "message_end", message: quiet });
    const end = events.find((event) => event.type === "message.end" && event.message.role === "assistant");
    expect(end?.type === "message.end" && end.message.text).toBe("");

    events.length = 0;
    await session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`);
    const silent = assistant("**NO_REPLY**");
    pi.emit({ type: "message_start", message: silent });
    pi.emit({ type: "message_end", message: silent });
    expect(events.some((event) => event.type === "silent.turn")).toBe(true);
    expect(events.some((event) => event.type === "message.end" && event.message.role === "assistant")).toBe(false);
    await session.dispose();
  });

  it("points react at the owner message this private run answers, not at hidden wakes", async () => {
    const branch: Array<{ type: string; id: string; message?: unknown }> = [];
    const pi = new FakePi();
    Object.assign(pi.sessionManager, { getBranch: () => branch });
    let seq = 0;
    const session = attachBotSession({ botId: "main", session: pi, newId: () => `live-${String((seq += 1))}` });
    const events = collect(session);
    const thanks = user("谢谢");
    pi.emit({ type: "message_start", message: thanks });
    pi.emit({ type: "message_end", message: thanks });
    branch.push({ type: "message", id: "entry-thanks", message: thanks });
    const echo = events.find((event) => event.type === "message.end" && event.message.role === "user");
    const liveId = echo?.type === "message.end" ? echo.messageId : "";
    expect(session.replyTarget?.()).toEqual({ messageId: "entry-thanks", liveId });

    const wake = user(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`);
    pi.emit({ type: "message_start", message: wake });
    pi.emit({ type: "message_end", message: wake });
    expect(session.replyTarget?.()).toBeUndefined();
    await session.dispose();
  });

  it("shows nothing for a private turn that only reacts and answers NO_REPLY", async () => {
    const pi = new FakePi();
    let seq = 0;
    const session = attachBotSession({ botId: "main", session: pi, newId: () => `id-${String((seq += 1))}` });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    const thanks = user("好的谢谢");
    pi.emit({ type: "message_start", message: thanks });
    pi.emit({ type: "message_end", message: thanks });
    const call: AssistantMessage = {
      ...assistant(""),
      content: [{ type: "toolCall", id: "r1", name: "react", arguments: { emoji: "👍" } }],
      stopReason: "toolUse",
    };
    pi.emit({ type: "message_start", message: call });
    pi.emit({ type: "message_end", message: call });
    pi.emit(toolStart("react", { emoji: "👍" }, "r1"));
    pi.emit({
      type: "tool_execution_end",
      toolCallId: "r1",
      toolName: "react",
      result: { content: [{ type: "text", text: "已回 👍" }] },
      isError: false,
    });
    const quiet = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message: quiet });
    pi.emit({ type: "message_end", message: quiet });
    const replies = events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
    );
    expect(replies.every((text) => text === "")).toBe(true);
    const tools = events.flatMap((event) => (event.type === "tool.update" ? [event.tool] : []));
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((tool) => tool.name === "react" && tool.class === "silent")).toBe(true);
    await session.dispose();
  });

  it("shows a sent image's stored original on the echo and saves it for history", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "u1" });
    const events = collect(session);
    const photo = { kind: "image" as const, url: "/api/media/abc.png", name: "猫.png", mimeType: "image/png" };
    await session.prompt("看看这张", { images: [{ type: "image", data: "AAAA", mimeType: "image/png" }], attachments: [photo] });
    const sent = pi.prompts[0] ?? "";
    // pi echoes the text it was given (plus its own image hint) with the resized image block.
    const echo: UserMessage = {
      role: "user",
      content: [{ type: "text", text: `${sent}\n[Image: original 4000x3000, displayed at 2000x1500.]` }, { type: "image", data: "BBBB", mimeType: "image/png" }],
      timestamp: 1_000,
    };
    pi.emit({ type: "message_start", message: echo });
    pi.emit({ type: "message_end", message: echo });
    const userEvents = events.filter(
      (event) => (event.type === "message.start" || event.type === "message.end") && event.message.role === "user",
    );
    expect(userEvents).toHaveLength(2);
    for (const event of userEvents) {
      expect((event.type === "message.start" || event.type === "message.end") && event.message.attachments).toEqual([photo]);
    }
    expect(pi.entries).toEqual([{ customType: USER_ATTACHMENTS_CUSTOM_TYPE, data: { attachments: [photo] } }]);

    // A later text-only message neither shows nor saves the earlier image.
    events.length = 0;
    pi.emit({ type: "message_start", message: user("再说一句") });
    pi.emit({ type: "message_end", message: user("再说一句") });
    expect(events.some((event) => event.type === "message.start" && event.message.attachments !== undefined)).toBe(false);
    expect(pi.entries).toHaveLength(1);
    await session.dispose();
  });

  it("gives the model a received video's link and shows the video, not the link, on the echo", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "u1" });
    const events = collect(session);
    const clip = { kind: "video" as const, url: "/api/v1/media/clip.mp4", name: "clip.mp4", mimeType: "video/mp4" };
    await session.prompt("这是什么", { attachments: [clip] });
    const sent = pi.prompts[0] ?? "";
    expect(sent.endsWith("这是什么\n[视频：/api/v1/media/clip.mp4]")).toBe(true);
    pi.emit({ type: "message_start", message: user(sent) });
    pi.emit({ type: "message_end", message: user(sent) });
    const start = events.find((event) => event.type === "message.start" && event.message.role === "user");
    expect(start?.type === "message.start" && start.message.text).toBe("这是什么");
    expect(start?.type === "message.start" && start.message.attachments).toEqual([clip]);
    expect(pi.entries).toEqual([{ customType: USER_ATTACHMENTS_CUSTOM_TYPE, data: { attachments: [clip] } }]);
    await session.dispose();
  });

  it("forgets an identity rejected before its input was echoed", async () => {
    const pi = new FakePi();
    vi.spyOn(pi, "prompt").mockRejectedValueOnce(new Error("rejected"));
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    await expect(session.prompt("重复", { clientId: "rejected-client" })).rejects.toThrow();
    await session.prompt("重复", { clientId: "delivered-client" });
    const message = user(pi.prompts[0]!);
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(messageIdentityOf(message).clientId).toBe("delivered-client");
    await session.dispose();
  });

  it("matches the complete queued input before considering image conversion suffixes", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    await session.prompt("a", { clientId: "short" });
    await session.prompt("ab", { clientId: "long" });
    const message = user(pi.prompts[1]!);
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(messageIdentityOf(message).clientId).toBe("long");
    await session.dispose();
  });

  it("echoes an image message with exactly the text the owner sent, so the server can match its clientId", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "u1" });
    const events = collect(session);
    const typed = "看看这两张\n\n\n第二张是改版";
    await session.prompt(typed, { images: [{ type: "image", data: "AAAA", mimeType: "image/heic" }], clientId: "image-client" });
    const sent = pi.prompts[0] ?? "";
    // What pi 0.86.1 puts in the user message for a prompt with images (agent-session _buildPromptMessages).
    const echo: UserMessage = {
      role: "user",
      content: [
        {
          type: "text",
          text: `${sent}\n\n[Image converted from image/heic to image/png.]\n[Image: original 1320x2868, displayed at 921x2000. Multiply coordinates by 1.43 to map to original image.]`,
        },
        { type: "image", data: "BBBB", mimeType: "image/png" },
      ],
      timestamp: 1_000,
    };
    pi.emit({ type: "message_start", message: echo });
    pi.emit({ type: "message_end", message: echo });
    const texts = events.flatMap((event) =>
      (event.type === "message.start" || event.type === "message.end") && event.message.role === "user" ? [event.message.text] : [],
    );
    expect(texts).toEqual([typed, typed]);
    expect(messageIdentityOf(echo).clientId).toBe("image-client");
    await session.dispose();
  });

  it("emits received before the model starts on an owner prompt", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.prompt("你好");
    expect(events[0]).toMatchObject({
      type: "bot.activity",
      botId: "main",
      activity: { kind: "received", label: "已收到" },
    });
    await session.dispose();
  });

  it("posts a line for a quiet job when the bot answers NO_REPLY", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${JOB_QUIET_PREFIX}编码（id-1）已经 15 分钟没有新输出，仍在运行。`);
    const message = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    const said = events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "system" ? [event.message.text] : [],
    );
    expect(said).toEqual(["后台任务「编码」已经 15 分钟没有新输出，仍在运行"]);
    await session.dispose();
  });

  it("refreshes mutable settings only when a queued room prompt owns the session", async () => {
    const pi = new HoldingPi();
    let level = "low";
    const applied: string[] = [];
    const session = attachBotSession({
      botId: "main", session: pi, now: () => 1,
      beforePrompt: () => { applied.push(level); },
    });
    const first = session.prompt("第一轮", { roomId: "room-a" });
    await flushMicrotasks();
    expect(applied).toEqual(["low"]);
    const queued = session.prompt("下一轮", { roomId: "room-b" });
    await flushMicrotasks();
    level = "high";
    expect(applied).toEqual(["low"]);
    pi.finish();
    await first;
    await flushMicrotasks();
    expect(applied).toEqual(["low", "high"]);
    pi.finish();
    await queued;
    level = "medium";
    const privateTurn = session.prompt("私聊");
    await flushMicrotasks();
    expect(applied).toEqual(["low", "high", "medium"]);
    pi.finish();
    await privateTurn;
    await session.dispose();
  });

  it("starts its own turn when a follow-up lands after pi settled but before the run cleared", async () => {
    // The ask's answer comes back exactly in that gap: pi's agent loop is over (not streaming) while
    // startRun has not cleared the run yet. Handed to pi now, the answer sits in its queue with
    // nothing to read it, so the asker never saw the reply (asks.json was already emptied).
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const turn = session.prompt("问代码工人：你好");
    await flushMicrotasks();
    pi.streaming = false;
    const answer = session.followUp(`[ASK] 代码工人 回复了你的问题「你好」：\n在的`);
    await flushMicrotasks();
    pi.finish();
    await turn;
    await flushMicrotasks();
    expect(pi.followUps).toEqual([]);
    expect(pi.prompts).toHaveLength(2);
    expect(pi.prompts[1]).toContain("回复了你的问题");
    pi.finish();
    await answer;
    await session.dispose();
  });

  it("swallows NO_REPLY on a wakeup turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`);
    expect(pi.prompts).toEqual([applyTimeStamp(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`, 3)]);
    const message = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(events.some((event) => event.type === "silent.turn" && event.reason === "wakeup")).toBe(true);
    expect(events.some((event) => event.type === "message.end")).toBe(false);
    await session.dispose();
  });

  it("says what a silent wakeup run did: tool count, duration, last tool", async () => {
    const pi = new FakePi();
    let clock = 1_000;
    const session = attachBotSession({ botId: "main", session: pi, now: () => clock, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`);
    pi.emit(toolStart("check_job", {}, "c1"));
    pi.emit(toolStart("web_fetch", { url: "https://example.com" }, "c2"));
    clock += 42_000;
    const message = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    const silent = events.find((event) => event.type === "silent.turn");
    expect(silent).toMatchObject({ reason: "wakeup", summary: { tools: 2, durationMs: 42_000, lastTool: "web_fetch" } });
    await session.dispose();
  });

  it("queues an external event behind a running turn and stays silent", async () => {
    const pi = new FakePi();
    pi.streaming = true;
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    const text = formatExternalEvent("github", "push");

    await session.followUp(text);
    expect(pi.prompts).toEqual([]);
    expect(pi.followUps).toEqual([applyTimeStamp(text, 3)]);

    pi.streaming = false;
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(text) });
    pi.emit({ type: "message_end", message: user(text) });
    const message = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(events.some((event) => event.type === "silent.turn" && event.reason === "wakeup")).toBe(true);
    await session.dispose();
  });

  it("reports the group turn's own activity and forgets it when the turn ends", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    expect(session.getActivity()).toBeNull();
    const roomTurn = session.prompt("[群聊消息 · 用户]\n在吗", { roomId: "team" });
    await flushMicrotasks();
    pi.emit({ type: "agent_start" });
    pi.emit(toolStart("bash", { command: "pnpm test" }, "c1"));
    // A reload reads this through bots.list: the busy line belongs to the room, not the 1:1 chat.
    expect(session.getActivity()).toMatchObject({ kind: "tool", roomId: "team" });
    pi.emit({ type: "message_start", message: assistant("在的") });
    pi.emit({ type: "message_end", message: assistant("在的") });
    expect(session.getActivity()?.roomId).toBe("team");
    pi.finish();
    await roomTurn;
    expect(session.getActivity()).toBeNull();
    await session.dispose();
  });

  it("keeps private input out of a running group turn and gives it its own turn", async () => {
    vi.useFakeTimers();
    const flushMicrotasks = async (): Promise<void> => {
      await vi.advanceTimersByTimeAsync(0);
    };
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const events = collect(session);
    const roomTurn = session.prompt("[群聊消息 · 用户]\n在吗", { roomId: "team" });
    await flushMicrotasks();
    expect(roomTurnFor("main")).toBe("team");
    const job = session.followUp(`${JOB_DONE_PREFIX}私聊任务 结束（成功，用时 1 分钟）`);
    const owner = session.steer("私聊一句");
    await flushMicrotasks();
    expect(pi.followUps).toEqual([]);
    expect(pi.steers).toEqual([]);
    expect(pi.prompts).toHaveLength(1);

    pi.finish();
    await roomTurn;
    await flushMicrotasks();
    expect(roomTurnFor("main")).toBeUndefined();
    expect(pi.prompts).toHaveLength(2);
    expect(pi.prompts[1]).toContain("私聊任务");
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    expect(pi.steers).toHaveLength(1);
    pi.emit({ type: "message_start", message: assistant("任务做完了") });
    pi.emit({ type: "message_end", message: assistant("任务做完了") });
    const reply = events.find((event) => event.type === "message.end" && event.message.text === "任务做完了");
    expect(reply?.type === "message.end" ? reply.message.roomId : "missing").toBeUndefined();
    pi.finish();
    await Promise.all([job, owner]);
    await session.dispose();
    vi.useRealTimers();
  });

  it("starts a group turn only after the private run ends", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const privateTurn = session.prompt("私聊");
    await flushMicrotasks();
    const roomTurn = session.prompt("[群聊消息 · 用户]\n在吗", { roomId: "team" });
    await flushMicrotasks();
    expect(pi.prompts).toHaveLength(1);
    expect(roomTurnFor("main")).toBeUndefined();
    pi.finish();
    await privateTurn;
    await flushMicrotasks();
    expect(pi.prompts).toHaveLength(2);
    expect(roomTurnFor("main")).toBe("team");
    pi.finish();
    await roomTurn;
    expect(roomTurnFor("main")).toBeUndefined();
    await session.dispose();
  });

  it("shows busy while a group turn waits for a private run", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const events = collect(session);
    const privateTurn = session.prompt("私聊");
    await flushMicrotasks();
    const roomTurn = session.prompt("[群聊消息 · 用户]\n在吗", { roomId: "team" });
    await flushMicrotasks();
    const busy = events.filter(
      (event) => event.type === "bot.activity" && event.activity?.label === "忙着，稍后回",
    );
    expect(busy).toHaveLength(1);
    expect(busy[0]).toMatchObject({
      type: "bot.activity",
      botId: "main",
      activity: { kind: "waiting_bot", label: "忙着，稍后回", roomId: "team" },
    });
    pi.finish();
    await privateTurn;
    await flushMicrotasks();
    pi.finish();
    await roomTurn;
    await session.dispose();
  });

  it("shows busy in the private chat while the owner's message waits for a group turn", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const events = collect(session);
    const roomTurn = session.prompt("[群聊消息 · 用户]\n在吗", { roomId: "team" });
    await flushMicrotasks();
    const owner = session.followUp("私聊里问一句");
    const jobNote = session.followUp(`${JOB_DONE_PREFIX}备份完成`);
    await flushMicrotasks();
    const busy = events.filter(
      (event) => event.type === "bot.activity" && event.activity?.label === "忙着，稍后回",
    );
    // One line for the owner's chat, none for the job note, and no roomId: it belongs to the 1:1 chat.
    expect(busy).toEqual([
      { type: "bot.activity", botId: "main", activity: { kind: "waiting_bot", label: "忙着，稍后回", since: 1 } },
    ]);
    pi.finish();
    await roomTurn;
    await flushMicrotasks();
    pi.finish();
    await flushMicrotasks();
    pi.finish();
    await Promise.all([owner, jobNote]);
    await session.dispose();
  });

  it("keeps the owner's reply in its lane when a job result is queued mid-turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user("帮我看看日志") });
    pi.emit({ type: "message_end", message: user("帮我看看日志") });
    pi.streaming = true;
    const jobText = `${JOB_DONE_PREFIX}测试任务结束`;
    await session.followUp(jobText);
    expect(pi.followUps).toEqual([applyTimeStamp(jobText, 3)]);

    const reply = assistant("日志里没有报错");
    pi.emit({ type: "message_start", message: reply });
    pi.emit({ type: "message_end", message: reply });
    const ownerReply = events.find((event) => event.type === "message.end" && event.message.role === "assistant");
    expect(ownerReply?.type === "message.end" && ownerReply.message.origin).toBeUndefined();
    const jobLines = () => events.filter((event) => event.type === "message.end" && event.message.role === "system" && event.message.origin === "job");
    expect(jobLines()).toEqual([]);

    // pi answers the queued follow-up later in the same run; its line comes when pi gets to it.
    pi.emit({ type: "message_start", message: user(jobText) });
    pi.emit({ type: "message_end", message: user(jobText) });
    // A scheduler template is a system line, so it never reads as the bot speaking.
    const [line] = jobLines();
    expect(line?.type === "message.end" && line.message.text).toContain("后台任务「测试任务」已完成");
    const silent = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message: silent });
    pi.emit({ type: "message_end", message: silent });
    expect(jobLines()).toHaveLength(1);
    await session.dispose();
  });

  it("shows a job's end line once whether the bot answers in text or checks with a tool first", async () => {
    for (const firstStep of [assistant("构建好了，产物在 dist/"), assistantToolCall("t1")]) {
      const pi = new FakePi();
      const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
      const events = collect(session);
      const jobText = `${JOB_DONE_PREFIX}构建 结束（成功，用时 2 分钟）\nok`;
      // dispose() rejects a job result still waiting for its turn; the server re-sends it on the
      // next start. This test only checks what the chat shows, so the rejection is expected here.
      const jobTurn = session.followUp(jobText).catch((error: unknown) => error);
      pi.emit({ type: "agent_start" });
      pi.emit({ type: "message_start", message: user(jobText) });
      pi.emit({ type: "message_end", message: user(jobText) });
      pi.emit({ type: "message_start", message: firstStep });
      pi.emit({ type: "message_end", message: firstStep });
      pi.emit({ type: "message_start", message: assistant("NO_REPLY") });
      pi.emit({ type: "message_end", message: assistant("NO_REPLY") });
      const lines = events.flatMap((event) => (event.type === "message.end" && event.message.role === "system" ? [event.message.text] : []));
      expect(lines).toEqual(["后台任务「构建」已完成（成功，用时 2 分钟）：ok"]);
      await session.dispose();
      expect(await jobTurn).toBeInstanceOf(Error);
    }
  });

  it("consolidates successful jobs in a merged result, and a retried prompt shows none again", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const events = collect(session);
    const merged = `${JOB_DONE_PREFIX}调研 A 结束（成功，用时 3 分钟）\nA 的结论\n\n${JOB_DONE_PREFIX}调研 B 结束（成功，用时 4 分钟）\nB 的结论`;
    pi.emit({ type: "agent_start" });
    // The fallback model re-runs the same prompt: pi echoes it a second time.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      pi.emit({ type: "message_start", message: user(merged) });
      pi.emit({ type: "message_end", message: user(merged) });
    }
    const lines = events.flatMap((event) => (event.type === "message.end" && event.message.role === "system" ? [event.message.text] : []));
    expect(lines).toEqual(["后台任务「调研 A」「调研 B」已完成"]);
    await session.dispose();
  });

  it("leaves a job note inside a group prompt to the room", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    const events = collect(session);
    const note = `${JOB_DONE_PREFIX}构建 结束（成功，用时 2 分钟）\nok`;
    const roomTurn = session.prompt(note, { roomId: "team" });
    await flushMicrotasks();
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_start", message: user(note) });
    pi.emit({ type: "message_end", message: user(note) });
    expect(events.some((event) => event.type === "message.end" && event.message.role === "system")).toBe(false);
    pi.finish();
    await roomTurn;
    await session.dispose();
  });

  it("marks visible wakeup replies with origin wakeup", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}看邮件`);
    const message = assistant("你的部署已经好了");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    const ended = events.find((event) => event.type === "message.end");
    expect(ended?.type === "message.end" && ended.message.origin).toBe("wakeup");
    await session.dispose();
  });

  it("shows ASK follow-up user echoes as origin bot", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    const message = user(`${ASK_FOLLOWUP_PREFIX}Bob 回复了你的问题「在吗」：\n在的`);
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    const ended = events.find((event) => event.type === "message.end" && event.message.role === "user");
    expect(ended?.type === "message.end" && ended.message.origin).toBe("bot");
    expect(ended?.type === "message.end" && ended.message.text).toBe(
      `${ASK_FOLLOWUP_PREFIX}Bob 回复了你的问题「在吗」：\n在的`,
    );
    await session.dispose();
  });

  it("posts a template when the asking bot answers NO_REPLY", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${ASK_FOLLOWUP_PREFIX}Bob 没有回复你的问题「在吗」`);
    const message = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    const ended = events.find((event) => event.type === "message.end" && event.message.role === "system");
    expect(ended?.type === "message.end" && ended.message.text).toBe("Bob 没有回复你的问题「在吗」");
    expect(ended?.type === "message.end" && ended.message.origin).toBe("job");
    await session.dispose();
  });

  it("does not dump a successful ask reply when the asking bot answers NO_REPLY", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${ASK_FOLLOWUP_PREFIX}Bob 回复了你的问题「在吗」：\n在的，这是一篇很长的报告`);
    const message = assistant("NO_REPLY");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(
      events.some((event) => event.type === "message.end" && event.message.role === "system"),
    ).toBe(false);
    await session.dispose();
  });

  it("marks visible job replies with origin job", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3, newId: () => "a1" });
    const events = collect(session);
    await session.followUp(`${JOB_DONE_PREFIX}测试任务结束`);
    const message = assistant("任务已经完成");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    const ended = events.find((event) => event.type === "message.end");
    expect(ended?.type === "message.end" && ended.message.origin).toBe("job");
    await session.dispose();
  });

  it("maps a streamed assistant message to the transcript entry pi saved for it", async () => {
    const pi = new FakePi();
    const branch: Array<{ type: string; id: string; message?: unknown }> = [];
    Object.assign(pi.sessionManager, { getBranch: () => branch });
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1, newId: () => "live-1" });
    const message = assistant("好的");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(session.persistedMessageId?.("live-1")).toBeUndefined();
    branch.push({ type: "message", id: "other", message: assistant("别的") }, { type: "message", id: "entry-9", message });
    expect(session.persistedMessageId?.("live-1")).toBe("entry-9");
    expect(session.persistedMessageId?.("unknown")).toBeUndefined();
    await session.dispose();
  });

  it("emits context.update after an assistant message_end", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1, newId: () => "a1" });
    const events = collect(session);
    const message = assistant("好的");
    pi.emit({ type: "message_start", message });
    pi.emit({ type: "message_end", message });
    expect(events.some((event) => event.type === "context.update")).toBe(true);
    expect(session.getContextUsage()?.percent).toBe(10);
    await session.dispose();
  });
});

describe("steer merge window", () => {
  class ImagePi extends FakePi {
    steerImages: ImageContent[][] = [];
    override async steer(text: string, images?: ImageContent[]): Promise<void> {
      await super.steer(text);
      this.steerImages.push(images ?? []);
    }
  }

  it("injects messages sent within the window as one steer, in order", async () => {
    vi.useFakeTimers();
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    pi.streaming = true;
    const first = session.steer("等一下");
    await vi.advanceTimersByTimeAsync(500);
    const second = session.steer("改用 JWT");
    await vi.advanceTimersByTimeAsync(500);
    expect(pi.steers).toEqual([]);

    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await Promise.all([first, second]);
    expect(pi.steers).toEqual([`${STEER_PREFIX}${applyTimeStamp("等一下\n改用 JWT", 1, "用户私聊")}`]);
    expect(pi.prompts).toEqual([]);
    await session.dispose();
    vi.useRealTimers();
  });

  it("starts a new turn with the merged text when the run ended inside the window", async () => {
    vi.useFakeTimers();
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1 });
    pi.streaming = true;
    const first = session.steer("第一句");
    const second = session.steer("第二句");
    pi.streaming = false;

    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await Promise.all([first, second]);
    expect(pi.steers).toEqual([]);
    expect(pi.prompts).toEqual([applyTimeStamp("第一句\n第二句", 1, "用户私聊")]);
    await session.dispose();
    vi.useRealTimers();
  });

  it("merges the images and attachments of the batch into the same steer", async () => {
    vi.useFakeTimers();
    const pi = new ImagePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 1, newId: () => "u1" });
    const events = collect(session);
    const cat = { kind: "image" as const, url: "/api/media/cat.png", name: "猫.png", mimeType: "image/png" };
    const dog = { kind: "image" as const, url: "/api/media/dog.png", name: "狗.png", mimeType: "image/png" };
    const catImage: ImageContent = { type: "image", data: "CAT", mimeType: "image/png" };
    const dogImage: ImageContent = { type: "image", data: "DOG", mimeType: "image/png" };
    pi.streaming = true;
    const first = session.steer("看这只", [catImage], [cat]);
    const second = session.steer("还有这只", [dogImage], [dog]);

    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await Promise.all([first, second]);
    expect(pi.steers).toHaveLength(1);
    expect(pi.steerImages).toEqual([[catImage, dogImage]]);

    // pi echoes the merged message with both images: the bubble carries both stored originals.
    const echo: UserMessage = {
      role: "user",
      content: [{ type: "text", text: pi.steers[0] ?? "" }, catImage, dogImage],
      timestamp: 1_000,
    };
    pi.emit({ type: "message_start", message: echo });
    const start = events.find((event) => event.type === "message.start" && event.message.role === "user");
    expect(start?.type === "message.start" && start.message.text).toBe("看这只\n还有这只");
    expect(start?.type === "message.start" && start.message.attachments).toEqual([cat, dog]);
    await session.dispose();
    vi.useRealTimers();
  });
});

describe.skip("server opener", () => {
  function shownTexts(events: ServerEvent[]): Array<{ text: string; createdAt: number }> {
    return events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" && event.message.text !== ""
        ? [{ text: event.message.text, createdAt: event.message.createdAt }]
        : [],
    );
  }

  it("says one short line when a chat run starts with tool calls only", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: assistantToolCall("c1", 2_000) });
    pi.emit({ type: "message_end", message: assistantToolCall("c2", 3_000) });
    expect(shownTexts(events)).toEqual([{ text: OPENER_TEXT, createdAt: 1_999 }]);
    expect(pi.entries).toEqual([{ customType: OPENER_CUSTOM_TYPE, data: { text: OPENER_TEXT, createdAt: 1_999 } }]);
    await session.dispose();
  });

  it("stays out of a run whose bot already said something", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: assistant("我先跑一下测试。") });
    pi.emit({ type: "message_end", message: assistantToolCall("c1") });
    expect(shownTexts(events).map((item) => item.text)).toEqual(["我先跑一下测试。"]);
    expect(pi.entries).toEqual([]);
    await session.dispose();
  });

  it("does not speak for a group-chat turn", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, runTrigger: "room" });
    const events = collect(session);
    pi.emit({ type: "agent_start" });
    pi.emit({ type: "message_end", message: assistantToolCall("c1") });
    expect(shownTexts(events)).toEqual([]);
    await session.dispose();
  });
});

describe("model failure attribution", () => {
  it("preserves a cancellation thrown by the fallback model", async () => {
    class CancelledFallbackPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length === 1) throw new Error("401 unauthorized");
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        throw error;
      }
    }
    const session = attachBotSession({
      botId: "main", session: new CancelledFallbackPi(), model: "primary", fallbackModel: "fallback", setModel: async () => undefined,
    });
    await expect(session.prompt("你好")).rejects.toMatchObject({ name: "AbortError" });
    await session.dispose();
  });

  it("does not start a fallback request after Stop during the model switch", async () => {
    class FailedPrimaryPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length === 1) throw new Error("401 unauthorized");
      }
    }
    const pi = new FailedPrimaryPi();
    let switched = (): void => undefined;
    let release = (): void => undefined;
    const switching = new Promise<void>((resolve) => { switched = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const session = attachBotSession({
      botId: "main", session: pi, model: "primary", fallbackModel: "fallback",
      setModel: async (model) => { if (model === "fallback") { switched(); await held; } },
    });
    const result = session.prompt("你好").catch((error: unknown) => error);
    await switching;
    await session.abort();
    release();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(pi.prompts).toHaveLength(1);
    await session.dispose();
  });

  it("disables pi retry during each fallback attempt and restores it", async () => {
    class RetryPi extends FakePi {
      autoRetryEnabled = true;
      readonly retryStates: boolean[] = [];
      setAutoRetryEnabled(enabled: boolean): void {
        this.autoRetryEnabled = enabled;
        this.retryStates.push(enabled);
      }
      override async prompt(text: string): Promise<void> {
        expect(this.autoRetryEnabled).toBe(false);
        this.prompts.push(text);
        if (this.prompts.length <= 2) throw new Error("503 provider private details");
      }
    }
    const pi = new RetryPi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main", session: pi, model: "primary", fallbackModel: "fallback",
      setModel: async (model) => { models.push(model); },
    });
    const events = collect(session);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const running = session.prompt("你好");
      await vi.advanceTimersByTimeAsync(10_000);
      await running;
    } finally {
      vi.useRealTimers();
    }
    expect(pi.retryStates).toEqual([false, true, false, true, false, true]);
    expect(models).toEqual(["fallback", "primary"]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "model.fallback", reason: "模型服务暂时不可用，请稍后重试。",
    }));
    await session.dispose();
  });

  it("does not switch models for invalid parameters", async () => {
    class ParameterPi extends FakePi {
      override async prompt(): Promise<void> { throw new Error("400 invalid parameter"); }
    }
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main", session: new ParameterPi(), model: "primary", fallbackModel: "fallback",
      setModel: async (model) => { models.push(model); },
    });
    await expect(session.prompt("你好")).rejects.toThrow("模型请求参数有误，请检查模型配置后重试。");
    expect(models).toEqual([]);
    await session.dispose();
  });

  it("still falls back for transport errors pi's retry pattern does not list", async () => {
    class ResetPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length <= 2) throw new Error("read ECONNRESET");
      }
    }
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main", session: new ResetPi(), model: "primary", fallbackModel: "fallback",
      setModel: async (model) => { models.push(model); },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const running = session.prompt("你好");
      await vi.advanceTimersByTimeAsync(10_000);
      await running;
    } finally {
      vi.useRealTimers();
    }
    expect(models).toEqual(["fallback", "primary"]);
    await session.dispose();
  });

  it("passes an owner stop through untouched", async () => {
    class AbortPi extends FakePi {
      override async prompt(): Promise<void> { throw new Error("This operation was aborted"); }
    }
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main", session: new AbortPi(), model: "primary", fallbackModel: "fallback",
      setModel: async (model) => { models.push(model); },
    });
    await expect(session.prompt("你好")).rejects.toThrow("This operation was aborted");
    expect(models).toEqual([]);
    await session.dispose();
  });

  it("drops the blocked run from model context on a moderation error", async () => {
    const pi = new FakePi();
    pi.branch.push({ type: "message", id: "earlier-1", message: user("上一轮") });
    const session = attachBotSession({ botId: "main", session: pi });
    pi.emit({ type: "agent_start" });
    const blocked: AssistantMessage = {
      ...assistant(""),
      stopReason: "error",
      errorMessage: '400: {"message":"Content Exists Risk"}',
    };
    pi.branch.push(
      { type: "message", id: "run-system", message: { role: "system", content: "", timestamp: 1_000 } },
      { type: "message", id: "run-user", message: user("敏感提问") },
      { type: "custom_message", id: "run-note" },
      { type: "message", id: "run-error", message: blocked },
    );
    pi.emit({ type: "message_end", message: blocked });
    pi.emit({ type: "agent_settled", aborted: false });
    expect(pi.edits).toEqual([
      { targetId: "run-user", replacement: null },
      { targetId: "run-error", replacement: null },
    ]);
    await session.dispose();
  });

  it("leaves context edits empty on non-moderation errors", async () => {
    const pi = new FakePi();
    pi.branch.push({ type: "message", id: "earlier-1", message: user("上一轮") });
    const session = attachBotSession({ botId: "main", session: pi });
    pi.emit({ type: "agent_start" });
    const failed: AssistantMessage = {
      ...assistant(""),
      stopReason: "error",
      errorMessage: "503 service unavailable",
    };
    pi.branch.push(
      { type: "message", id: "run-user", message: user("普通提问") },
      { type: "message", id: "run-error", message: failed },
    );
    pi.emit({ type: "message_end", message: failed });
    pi.emit({ type: "agent_settled", aborted: false });
    expect(pi.edits).toEqual([]);
    await session.dispose();
  });

  it("switches to the fallback model on a moderation error", async () => {
    class ModerationPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        this.emit({ type: "agent_start" });
        if (this.prompts.length === 1) {
          const blocked: AssistantMessage = {
            ...assistant(""),
            stopReason: "error",
            errorMessage: '400: {"message":"Content Exists Risk"}',
          };
          this.branch.push(
            { type: "message", id: "run-user", message: user(text) },
            { type: "message", id: "run-error", message: blocked },
          );
          this.emit({ type: "message_end", message: blocked });
          this.emit({ type: "agent_settled", aborted: false });
          return;
        }
        const ok = assistant("备用模型回答");
        this.emit({ type: "message_end", message: ok });
        this.emit({ type: "agent_settled", aborted: false });
      }
    }
    const pi = new ModerationPi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      setModel: async (model) => {
        models.push(model);
      },
    });
    await session.prompt("你好");
    expect(models).toEqual(["fallback", "primary"]);
    expect(pi.edits).toEqual([
      { targetId: "run-user", replacement: null },
      { targetId: "run-error", replacement: null },
    ]);
    await session.dispose();
  });

  it("skips the primary model during the 10-minute cooldown after fallback succeeds", async () => {
    class FailedOncePi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length <= 2) throw new Error("503 provider unavailable");
      }
    }
    let clock = 1_000;
    const pi = new FailedOncePi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      now: () => clock,
      setModel: async (model) => { models.push(model); },
    });
    const events = collect(session);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = session.prompt("第一句");
      await vi.advanceTimersByTimeAsync(10_000);
      await first;
    } finally {
      vi.useRealTimers();
    }
    clock += 5 * 60_000;
    await session.prompt("第二句");
    expect(pi.prompts).toHaveLength(4);
    expect(models).toEqual(["fallback", "primary", "fallback", "primary"]);
    expect(events.filter((event) => event.type === "model.fallback")).toHaveLength(1);
    await session.dispose();
  });

  it("tries the primary model again once the 10-minute cooldown expires", async () => {
    class FailedOncePi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length <= 2) throw new Error("503 provider unavailable");
      }
    }
    let clock = 1_000;
    const pi = new FailedOncePi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      now: () => clock,
      setModel: async (model) => { models.push(model); },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = session.prompt("第一句");
      await vi.advanceTimersByTimeAsync(10_000);
      await first;
    } finally {
      vi.useRealTimers();
    }
    clock += 10 * 60_000;
    await session.prompt("第二句");
    expect(pi.prompts).toHaveLength(4);
    expect(models).toEqual(["fallback", "primary"]);
    await session.dispose();
  });

  it("does not start a cooldown when both primary and fallback fail", async () => {
    class BothFailOncePi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length <= 3) throw new Error("503 provider unavailable");
      }
    }
    let clock = 1_000;
    const pi = new BothFailOncePi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      now: () => clock,
      setModel: async (model) => { models.push(model); },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reply = session.prompt("第一句");
      const settled = expect(reply).rejects.toThrow("模型服务暂时不可用，请稍后重试。");
      await vi.advanceTimersByTimeAsync(10_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
    clock += 1_000;
    await session.prompt("第二句");
    expect(pi.prompts).toHaveLength(4);
    expect(models).toEqual(["fallback", "primary"]);
    await session.dispose();
  });

  it("clears the primary cooldown when a provider API key is saved", async () => {
    class FailedOncePi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length === 1) throw new Error("401 unauthorized");
      }
    }
    let clock = 1_000;
    const pi = new FailedOncePi();
    const models: string[] = [];
    const savedKeys: Array<{ providerId: string; apiKey: string }> = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      now: () => clock,
      setModel: async (model) => { models.push(model); },
      setProviderApiKey: async (providerId, apiKey) => { savedKeys.push({ providerId, apiKey }); },
    });
    await session.prompt("第一句");
    await session.setProviderApiKey?.("deepseek", "new-key");
    clock += 1_000;
    await session.prompt("第二句");
    expect(savedKeys).toEqual([{ providerId: "deepseek", apiKey: "new-key" }]);
    expect(pi.prompts).toHaveLength(3);
    expect(models).toEqual(["fallback", "primary"]);
    await session.dispose();
  });

  it("does not start a cooldown when the primary fails with content moderation", async () => {
    class ModerationOncePi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        this.emit({ type: "agent_start" });
        if (this.prompts.length === 1) {
          const blocked: AssistantMessage = {
            ...assistant(""),
            stopReason: "error",
            errorMessage: '400: {"message":"Content Exists Risk"}',
          };
          this.branch.push(
            { type: "message", id: "run-user", message: user(text) },
            { type: "message", id: "run-error", message: blocked },
          );
          this.emit({ type: "message_end", message: blocked });
          this.emit({ type: "agent_settled", aborted: false });
          return;
        }
        const ok = assistant("回答");
        this.emit({ type: "message_end", message: ok });
        this.emit({ type: "agent_settled", aborted: false });
      }
    }
    let clock = 1_000;
    const pi = new ModerationOncePi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      now: () => clock,
      setModel: async (model) => { models.push(model); },
    });
    await session.prompt("敏感词");
    clock += 1_000;
    await session.prompt("正常问题");
    expect(pi.prompts).toHaveLength(3);
    expect(models).toEqual(["fallback", "primary"]);
    await session.dispose();
  });

  it("retries the primary once on a transient network error without falling back or starting a cooldown", async () => {
    class BlipPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length === 1) throw new Error("read ECONNRESET");
      }
    }
    let clock = 1_000;
    const pi = new BlipPi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      now: () => clock,
      setModel: async (model) => { models.push(model); },
    });
    const events = collect(session);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = session.prompt("第一句");
      await vi.advanceTimersByTimeAsync(10_000);
      await first;
    } finally {
      vi.useRealTimers();
    }
    expect(pi.prompts).toHaveLength(2);
    expect(models).toEqual([]);
    expect(events.filter((event) => event.type === "model.fallback")).toEqual([]);
    clock += 1_000;
    await session.prompt("第二句");
    expect(pi.prompts).toHaveLength(3);
    expect(models).toEqual([]);
    await session.dispose();
  });

  it("switches to the fallback when the primary fails twice with a transient error", async () => {
    class TwiceNetworkFailPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length <= 2) throw new Error("read ECONNRESET");
      }
    }
    const pi = new TwiceNetworkFailPi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      setModel: async (model) => { models.push(model); },
    });
    const events = collect(session);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const running = session.prompt("你好");
      await vi.advanceTimersByTimeAsync(10_000);
      await running;
    } finally {
      vi.useRealTimers();
    }
    expect(pi.prompts).toHaveLength(3);
    expect(models).toEqual(["fallback", "primary"]);
    expect(events.filter((event) => event.type === "model.fallback")).toHaveLength(1);
    await session.dispose();
  });

  it("switches to the fallback at once on an auth failure without retrying the primary", async () => {
    class AuthFailPi extends FakePi {
      override async prompt(text: string): Promise<void> {
        this.prompts.push(text);
        if (this.prompts.length === 1) throw new Error("401 unauthorized");
      }
    }
    const pi = new AuthFailPi();
    const models: string[] = [];
    const session = attachBotSession({
      botId: "main",
      session: pi,
      model: "primary",
      fallbackModel: "fallback",
      setModel: async (model) => { models.push(model); },
    });
    const events = collect(session);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await session.prompt("你好");
    } finally {
      vi.useRealTimers();
    }
    expect(pi.prompts).toHaveLength(2);
    expect(models).toEqual(["fallback", "primary"]);
    expect(events.filter((event) => event.type === "model.fallback")).toHaveLength(1);
    await session.dispose();
  });
});

describe("job results during a private run", () => {
  it("answers two results that arrive mid-run in one turn, in arrival order", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const owner = session.prompt("帮我把两个子任务派出去");
    await flushMicrotasks();
    const first = session.followUp(`${JOB_DONE_PREFIX}调研 A 结束：A 的结论`);
    const second = session.followUp(`${JOB_DONE_PREFIX}调研 B 结束：B 的结论`);
    await flushMicrotasks();
    // Nothing reaches pi's one-at-a-time queue while the run goes.
    expect(pi.followUps).toEqual([]);
    expect(pi.prompts).toHaveLength(1);

    pi.finish();
    await owner;
    await flushMicrotasks();
    expect(pi.prompts).toHaveLength(2);
    const merged = pi.prompts[1] ?? "";
    expect(merged.indexOf("A 的结论")).toBeGreaterThan(-1);
    expect(merged.indexOf("A 的结论")).toBeLessThan(merged.indexOf("B 的结论"));
    pi.finish();
    await Promise.all([first, second]);
    expect(pi.prompts).toHaveLength(2);
    await session.dispose();
  });

  it("starts a turn for a single result when the bot is idle, as before", async () => {
    const pi = new FakePi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const text = `${JOB_DONE_PREFIX}备份完成`;
    await session.followUp(text);
    expect(pi.prompts).toEqual([applyTimeStamp(text, 3)]);
    expect(pi.followUps).toEqual([]);
    await session.dispose();
  });

  it("keeps other follow-ups in pi's queue, one turn each", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const owner = session.prompt("在吗");
    await flushMicrotasks();
    await session.followUp(`${ASK_FOLLOWUP_PREFIX}Bob 回复了你的问题「在吗」：\n在`);
    await session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`);
    expect(pi.followUps).toHaveLength(2);
    pi.finish();
    await owner;
    await session.dispose();
  });

  it("fails every batched result when the merged turn cannot be sent", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const owner = session.prompt("先忙这个");
    await flushMicrotasks();
    const first = session.followUp(`${JOB_DONE_PREFIX}任务一结束`);
    const second = session.followUp(`${JOB_DONE_PREFIX}任务二结束`);
    const settled = Promise.allSettled([first, second]);
    await flushMicrotasks();
    pi.prompt = async () => {
      throw new Error("provider down");
    };
    pi.finish();
    await owner;
    const results = await settled;
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    await session.dispose();
  });

  it("does not count batched results as delivered when the session closes first", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    expect(session.hasPendingJobResults?.()).toBe(false);
    void session.prompt("长任务");
    await flushMicrotasks();
    const pending = session.followUp(`${JOB_DONE_PREFIX}任务结束`);
    await flushMicrotasks();
    expect(session.hasPendingJobResults?.()).toBe(true);
    await session.dispose();
    expect(session.hasPendingJobResults?.()).toBe(false);
    await expect(pending).rejects.toThrow("会话已关闭");
  });

  it("transfers batched job results to a replacement session without failing them on dispose", async () => {
    const oldPi = new HoldingPi();
    const oldSession = attachBotSession({ botId: "main", session: oldPi, now: () => 3 });
    void oldSession.prompt("长任务");
    await flushMicrotasks();
    const first = oldSession.followUp(`${JOB_DONE_PREFIX}任务一完成`);
    const second = oldSession.followUp(`${JOB_DONE_PREFIX}任务二完成`);
    await flushMicrotasks();

    const batch = oldSession.takePendingJobBatch?.();
    expect(batch?.texts).toHaveLength(2);
    expect(oldSession.hasPendingJobResults?.()).toBe(false);
    await oldSession.dispose();

    const freshPi = new HoldingPi();
    const freshSession = attachBotSession({ botId: "main", session: freshPi, now: () => 4 });
    const delivered = freshSession.deliverJobBatch?.(batch!);
    await flushMicrotasks();
    expect(freshPi.prompts).toHaveLength(1);
    expect(freshPi.prompts[0]).toContain("任务一完成");
    expect(freshPi.prompts[0]).toContain("任务二完成");
    freshPi.finish();
    await delivered;
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    await freshSession.dispose();
  });
  it("drops held results to a later delivery when the owner stops the run, without a new turn", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const owner = session.prompt("先做这个");
    await flushMicrotasks();
    const held = session.followUp(`${JOB_DONE_PREFIX}任务一结束`);
    const settled = Promise.allSettled([held]);
    await flushMicrotasks();
    await session.abort();
    pi.finish();
    await owner;
    await flushMicrotasks();
    const [result] = await settled;
    expect(result?.status).toBe("rejected");
    expect(result?.status === "rejected" ? String(result.reason) : "").toContain("你停止了这一轮");
    expect(pi.prompts).toHaveLength(1);
    expect(pi.followUps).toEqual([]);
    await session.dispose();
  });

  it("waits for a preempting private run before delivering a flushed job batch instead of throwing a false receipt error", async () => {
    const pi = new HoldingPi();
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const firstRun = session.prompt("第一轮");
    await flushMicrotasks();
    const jobDelivery = session.followUp(`${JOB_DONE_PREFIX}后台结果`, undefined, undefined, undefined, "job-race-1");
    await flushMicrotasks();

    // Start a second owner run synchronously inside the same tick as firstRun settling so it
    // enters privateRunGoing() before flushJobResults() calls startRun().
    pi.finish();
    await firstRun;
    // Queue another private run while flushJobResults is still yielding on waitWhileCompacting/waitForPlace.
    // Even simpler: while a room turn is already running when flushJobResults wakes, the batch waits
    // for it instead of calling queueFollowUp().
    const roomPi = new HoldingPi();
    const roomSession = attachBotSession({ botId: "room-race", session: roomPi, now: () => 3 });
    const owner1 = roomSession.prompt("私聊一");
    await flushMicrotasks();
    const heldJob = roomSession.followUp(`${JOB_DONE_PREFIX}房间竞态任务`, undefined, undefined, undefined, "job-race-2");
    await flushMicrotasks();
    const preemptRoom = roomSession.prompt("群聊插队", { roomId: "r1" });
    roomPi.finish();
    await owner1;
    await flushMicrotasks();
    // Now preemptRoom owns the session; deliverJobBatchInternal must wait on it and NOT queueFollowUp.
    expect(roomPi.prompts).toHaveLength(2);
    expect(roomPi.followUps).toEqual([]);
    roomPi.finish();
    await preemptRoom;
    await flushMicrotasks();
    expect(roomPi.prompts).toHaveLength(3);
    expect(roomPi.prompts[2]).toContain("房间竞态任务");
    roomPi.finish();
    await expect(heldJob).rejects.toThrow("结果尚未处理");
    expect(roomPi.followUps).toEqual([]);
    await roomSession.dispose();

    pi.finish();
    await expect(jobDelivery).rejects.toThrow("结果尚未处理");
    await session.dispose();
  });

  it("treats dynamically handed-off bash/ssh tool calls as arming a later wakeup", async () => {
    const pi = new HoldingPi();
    let customCalls = 0;
    pi.sendCustomMessage = async () => {
      customCalls += 1;
    };
    const session = attachBotSession({ botId: "main", session: pi, now: () => 3 });
    const turn = session.prompt("跑测试然后告诉我");
    await flushMicrotasks();
    pi.emit({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "pnpm test" },
    });
    pi.emit({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "已转到后台" }], details: { jobId: "j-1" } },
      isError: false,
    });
    pi.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "已在后台跑测试，跑完我再告诉你" }],
        api: "openai-completions",
        provider: "deepseek",
        model: "deepseek-chat",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 3,
      },
    });
    pi.finish();
    await turn;
    expect(customCalls).toBe(0);
    await session.dispose();
  });
});
