import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { ASK_FOLLOWUP_PREFIX } from "./follow-up.js";
import type { RunLogSink } from "./run-log.js";
import { attachBotSession, STEER_MERGE_MS, type PiSessionLike } from "./session-runtime.js";
import { JOB_FOLLOWUP_PREFIX, WAKEUP_FOLLOWUP_PREFIX } from "./wakeup-format.js";

const WALL_CLOCK = 1_700_000_000_000;

class FakePi implements PiSessionLike {
  streaming = false;
  steers: string[] = [];
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

  get isStreaming(): boolean {
    return this.streaming;
  }

  emit(event: AgentSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(): Promise<void> {}
  async followUp(): Promise<void> {}
  async steer(text: string): Promise<void> {
    this.steers.push(text);
  }
  async abort(): Promise<void> {
    this.streaming = false;
  }
  async compact(): Promise<unknown> {
    return undefined;
  }
  getContextUsage() {
    return undefined;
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

interface CapturedLog {
  fields: Record<string, unknown>;
  msg: string;
}

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content: text === "" ? [] : [{ type: "text", text }],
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
    ...(stopReason === "error" ? { errorMessage: "provider exploded" } : {}),
    timestamp: WALL_CLOCK,
  };
}

interface Harness {
  pi: FakePi;
  logs: CapturedLog[];
  advance(ms: number): void;
  session: ReturnType<typeof attachBotSession>;
}

function harness(options?: { runTrigger?: "chat" | "room"; roomId?: string }): Harness {
  const pi = new FakePi();
  const logs: CapturedLog[] = [];
  let clock = 0;
  let runCounter = 0;
  const sink: RunLogSink = {
    info: (fields, msg) => {
      logs.push({ fields, msg });
    },
  };
  const session = attachBotSession({
    botId: "main",
    session: pi,
    now: () => WALL_CLOCK,
    monotonic: () => clock,
    newRunId: () => `run-${String((runCounter += 1))}`,
    log: sink,
    ...(options?.runTrigger !== undefined ? { runTrigger: options.runTrigger } : {}),
    ...(options?.roomId !== undefined ? { roomId: options.roomId } : {}),
  });
  return {
    pi,
    logs,
    session,
    advance(ms: number): void {
      clock += ms;
    },
  };
}

function delta(text: string): AgentSessionEvent {
  return {
    type: "message_update",
    message: assistant(""),
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: assistant("") },
  } as AgentSessionEvent;
}

function messagesOf(logs: CapturedLog[]): string[] {
  return logs.map((log) => log.msg);
}

describe("run timing logs", () => {
  it("logs started, first_response and finished for a chat turn", async () => {
    const h = harness();
    await h.session.prompt("帮我看看部署");
    h.pi.streaming = true;
    h.pi.emit({ type: "agent_start" });
    h.advance(40);
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("好"));
    h.advance(60);
    h.pi.emit({ type: "message_end", message: assistant("好了") });
    h.pi.emit({ type: "agent_settled", aborted: false });
    h.pi.streaming = false;

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.first_response", "run.finished"]);
    const [started, first, finished] = h.logs;
    expect(started?.fields).toEqual({
      runId: "run-1",
      trigger: "chat",
      botId: "main",
      at: WALL_CLOCK,
    });
    expect(first?.fields).toEqual({
      runId: "run-1",
      trigger: "chat",
      botId: "main",
      firstResponseMs: 40,
    });
    expect(finished?.fields).toEqual({
      runId: "run-1",
      trigger: "chat",
      botId: "main",
      outcome: "success",
      totalMs: 100,
      executionWallMs: 100,
      inputTokens: 10,
      cacheReadTokens: 0,
      outputTokens: 5,
      modelCalls: 1,
    });
    await h.session.dispose();
  });

  it("reports a provider error as outcome error", async () => {
    const h = harness();
    await h.session.prompt("hi");
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit({ type: "message_end", message: assistant("", "error") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.finished"]);
    expect(h.logs[1]?.fields["outcome"]).toBe("error");
    await h.session.dispose();
  });

  it("reports an aborted turn exactly once", async () => {
    const h = harness();
    await h.session.prompt("hi");
    h.pi.streaming = true;
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("正在"));
    h.advance(25);
    await h.session.abort();
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.first_response", "run.finished"]);
    expect(h.logs[2]?.fields["outcome"]).toBe("aborted");
    await h.session.dispose();
  });

  it("never counts a hidden NO_REPLY wakeup as a response", async () => {
    const h = harness();
    await h.session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}检查部署`);
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("NO_REPLY") });
    h.pi.emit({ type: "message_end", message: assistant("NO_REPLY") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.finished"]);
    expect(h.logs[0]?.fields["trigger"]).toBe("wakeup");
    expect(h.logs[1]?.fields).toMatchObject({ trigger: "wakeup", outcome: "silent" });
    await h.session.dispose();
  });

  it("counts a visible wakeup reply once it is delivered", async () => {
    const h = harness();
    await h.session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}看邮件`);
    h.pi.emit({ type: "agent_start" });
    h.advance(30);
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("有两封"));
    h.pi.emit({ type: "message_end", message: assistant("有两封") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.first_response", "run.finished"]);
    expect(h.logs[1]?.fields["firstResponseMs"]).toBe(30);
    expect(h.logs[2]?.fields["outcome"]).toBe("success");
    await h.session.dispose();
  });

  it("treats a job-return prompt as its own run", async () => {
    const h = harness();
    await h.session.followUp(`${JOB_FOLLOWUP_PREFIX}测试任务结束`);
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("任务完成"));
    h.pi.emit({ type: "message_end", message: assistant("任务完成") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(h.logs[0]?.fields["trigger"]).toBe("job");
    await h.session.dispose();
  });

  it("keeps a steered follow-up inside the same run", async () => {
    const h = harness();
    await h.session.prompt("hi");
    h.pi.streaming = true;
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("第一段"));
    vi.useFakeTimers();
    const steered = h.session.steer("改用 JWT");
    await vi.advanceTimersByTimeAsync(STEER_MERGE_MS);
    await steered;
    vi.useRealTimers();
    h.pi.emit(delta("第二段"));
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.first_response", "run.finished"]);
    await h.session.dispose();
  });

  it("times a queued follow-up from submission and execution separately", async () => {
    const h = harness();
    h.pi.streaming = true;
    await h.session.followUp(`${WAKEUP_FOLLOWUP_PREFIX}排队`);
    h.advance(100);
    h.pi.streaming = false;
    h.pi.emit({ type: "agent_start" });
    h.advance(20);
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("好"));
    h.advance(80);
    h.pi.emit({ type: "agent_settled", aborted: false });

    const finished = h.logs.find((log) => log.msg === "run.finished");
    expect(finished?.fields["totalMs"]).toBe(200);
    expect(finished?.fields["executionWallMs"]).toBe(100);
    await h.session.dispose();
  });

  it("tags room turns with the room id", async () => {
    const h = harness({ runTrigger: "room", roomId: "room-1" });
    await h.session.prompt("大家好");
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("你好"));
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(h.logs[0]?.fields).toMatchObject({ trigger: "room", roomId: "room-1", botId: "main" });
    expect(h.logs[1]?.fields).toMatchObject({ trigger: "room", roomId: "room-1" });
    await h.session.dispose();
  });

  it("does not count a room NO_REPLY as a response", async () => {
    const h = harness({ runTrigger: "room", roomId: "room-1" });
    await h.session.prompt("大家好");
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("NO_REPLY"));
    h.pi.emit({ type: "message_end", message: assistant("NO_REPLY") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.finished"]);
    expect(h.logs[1]?.fields).toMatchObject({ trigger: "room", outcome: "silent" });
    await h.session.dispose();
  });

  it("never logs prompt, reply or tool content", async () => {
    const h = harness();
    await h.session.prompt("主人的秘密口令");
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("机密回复内容"));
    h.pi.emit({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "generate_image",
      args: { prompt: "秘密画面" },
    });
    h.pi.emit({ type: "message_end", message: assistant("机密回复内容") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    const serialized = JSON.stringify(h.logs);
    expect(serialized).not.toContain("秘密口令");
    expect(serialized).not.toContain("机密回复内容");
    expect(serialized).not.toContain("秘密画面");
    const allowed = new Set([
      "runId",
      "trigger",
      "botId",
      "roomId",
      "at",
      "firstResponseMs",
      "outcome",
      "totalMs",
      "executionWallMs",
      "inputTokens",
      "cacheReadTokens",
      "outputTokens",
      "modelCalls",
    ]);
    for (const log of h.logs) {
      for (const key of Object.keys(log.fields)) expect(allowed.has(key)).toBe(true);
    }
    await h.session.dispose();
  });

  it("carries a group turn's room id and trigger from begin to finished", async () => {
    const h = harness();
    await h.session.prompt("[群聊设定] 大家好", { roomId: "room-7" });
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("你好"));
    h.pi.emit({ type: "message_end", message: assistant("你好") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    const finished = h.logs.find((log) => log.msg === "run.finished");
    expect(h.logs[0]?.fields).toMatchObject({ trigger: "room", roomId: "room-7" });
    expect(finished?.fields).toMatchObject({ trigger: "room", roomId: "room-7", outcome: "success" });
    // Confirmed at the end, like any group reply.
    expect(messagesOf(h.logs)).toEqual(["run.started", "run.first_response", "run.finished"]);
    await h.session.dispose();
  });

  it("logs a shared-session group NO_REPLY as silent, with no first response", async () => {
    const h = harness();
    await h.session.prompt("[群聊设定] 大家好", { roomId: "room-7" });
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit(delta("NO_REPLY"));
    h.pi.emit({ type: "message_end", message: assistant("NO_REPLY") });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(messagesOf(h.logs)).toEqual(["run.started", "run.finished"]);
    expect(h.logs[1]?.fields).toMatchObject({ trigger: "room", roomId: "room-7", outcome: "silent" });
    await h.session.dispose();
  });

  it("adds up every model call of a run", async () => {
    const h = harness();
    await h.session.prompt("查一下");
    h.pi.emit({ type: "agent_start" });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit({ type: "message_end", message: { ...assistant(""), usage: { ...assistant("").usage, input: 100, cacheRead: 900, output: 20 } } });
    h.pi.emit({ type: "message_start", message: assistant("") });
    h.pi.emit({ type: "message_end", message: { ...assistant("好了"), usage: { ...assistant("").usage, input: 30, cacheRead: 1000, output: 7 } } });
    h.pi.emit({ type: "agent_settled", aborted: false });

    expect(h.logs.find((log) => log.msg === "run.finished")?.fields).toMatchObject({
      inputTokens: 130,
      cacheReadTokens: 1900,
      outputTokens: 27,
      modelCalls: 2,
    });
    await h.session.dispose();
  });

  it("names ask_bot follow-ups ask, not job", async () => {
    const h = harness();
    await h.session.prompt(`${ASK_FOLLOWUP_PREFIX} 小记 回复了你的问题「几点开会」：\n十点`);
    expect(h.logs[0]?.fields).toMatchObject({ trigger: "ask" });
    await h.session.dispose();
  });
});
