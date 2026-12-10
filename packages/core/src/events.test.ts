import type { AssistantMessage, JsonObject, ToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ServerEvent, ToolCallView } from "@pibot/protocol";
import { describe, expect, it } from "vitest";
import {
  createEventMapper,
  MAX_TOOL_OUTPUT_CHARS,
  stripImagePlaceholders,
  summarizeToolCall,
  toolIntentFromArgs,
  TOOL_INTENT_MAX_CHARS,
  truncateToolOutput,
  usageFromAssistantMessage,
  type AssistantUsage,
  type EventMapper,
} from "./events.js";
import { STEER_PREFIX } from "./steer.js";
import { recordSubagentStep } from "./tools/subagent-steps.js";

const BOT = "main";

function assistant(partial: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1_000,
    ...partial,
  };
}

function toolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function text(value: string) {
  return { type: "text" as const, text: value };
}

function mapper(): EventMapper {
  let counter = 0;
  return createEventMapper({
    botId: BOT,
    now: () => 5_000,
    newId: () => `m${(counter += 1)}`,
  });
}

function feed(instance: EventMapper, ...events: AgentSessionEvent[]): ServerEvent[] {
  return events.flatMap((event) => instance.map(event));
}

function toolsOf(events: ServerEvent[]): ToolCallView[] {
  return events.flatMap((event) => (event.type === "tool.update" ? [event.tool] : []));
}

describe("events: turn state", () => {
  it("maps agent_start/agent_settled to turn.state and de-duplicates", () => {
    const m = mapper();
    expect(feed(m, { type: "agent_start" })).toEqual([{ type: "turn.state", botId: BOT, state: "running" }]);
    expect(feed(m, { type: "turn_start" })).toEqual([]);
    expect(feed(m, { type: "agent_start" })).toEqual([]);
    expect(feed(m, { type: "agent_settled", aborted: false })).toEqual([{ type: "turn.state", botId: BOT, state: "idle" }]);
    expect(feed(m, { type: "agent_settled", aborted: false })).toEqual([]);
  });
});

describe("events: assistant stream", () => {
  it("streams text deltas and a final message", () => {
    const m = mapper();
    const started = feed(m, { type: "message_start", message: assistant({ content: [] }) });
    expect(started).toEqual([
      { type: "message.start", message: { id: "m1", botId: BOT, role: "assistant", text: "", createdAt: 1_000 } },
    ]);

    const delta = feed(m, {
      type: "message_update",
      message: assistant({ content: [text("你")] }),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你", partial: assistant() },
    });
    expect(delta).toEqual([{ type: "message.delta", botId: BOT, messageId: "m1", textDelta: "你" }]);

    const ended = feed(m, { type: "message_end", message: assistant({ content: [text("你好")] }) });
    expect(ended).toEqual([
      {
        type: "message.end",
        botId: BOT,
        messageId: "m1",
        message: { id: "m1", botId: BOT, role: "assistant", text: "你好", createdAt: 1_000 },
      },
    ]);
  });

  it("streams thinking deltas as flagged message deltas and keeps the reasoning on message.end", () => {
    const m = mapper();
    const started = feed(m, { type: "message_start", message: assistant() });
    const id = started[0]?.type === "message.start" ? started[0].message.id : "";
    const events = feed(m, {
      type: "message_update",
      message: assistant(),
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: assistant() },
    });
    expect(events).toEqual([{ type: "message.delta", botId: BOT, messageId: id, textDelta: "hmm", thinking: true }]);
    const ended = feed(m, {
      type: "message_end",
      message: assistant({ content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "好" }] }),
    });
    expect(ended[0]).toMatchObject({ type: "message.end", message: { text: "好", thinking: "hmm" } });
  });

  it("echoes user messages with a stable id", () => {
    const m = mapper();
    const user = { role: "user" as const, content: "在吗", timestamp: 7_000 };
    const started = feed(m, { type: "message_start", message: user });
    expect(started).toHaveLength(1);
    const id = started[0]?.type === "message.start" ? started[0].message.id : "";
    expect(id).toBe("m1");
    const ended = feed(m, { type: "message_end", message: user });
    expect(ended).toEqual([
      {
        type: "message.end",
        botId: BOT,
        messageId: "m1",
        message: { id: "m1", botId: BOT, role: "user", text: "在吗", createdAt: 7_000 },
      },
    ]);
  });
});

describe("events: tool calls", () => {
  it("summarises tools without leaking raw argument JSON", () => {
    expect(summarizeToolCall("bash", { command: "pnpm test" })).toBe("bash: pnpm test");
    expect(summarizeToolCall("bash", { command: "cd /tmp\nls -la" })).toBe("bash: cd /tmp");
    expect(summarizeToolCall("read", { path: "/etc/hosts" })).toBe("read: /etc/hosts");
    expect(summarizeToolCall("grep", { pattern: "TODO" })).toBe("grep: TODO");
    expect(summarizeToolCall("bash", { command: "x".repeat(400) })).toHaveLength("bash: ".length + 160);
    expect(summarizeToolCall("mystery", { nope: { nested: true } })).toBe("mystery");
    expect(summarizeToolCall("mystery", null)).toBe("mystery");
  });

  it("emits running -> ok with class, summary and output", () => {
    const m = mapper();
    const call = toolCall("c1", "bash", { command: "pnpm test" });
    const message = assistant({ content: [text("跑一下测试"), call] });
    feed(m, { type: "message_start", message });
    const ended = feed(m, { type: "message_end", message });
    expect(ended[0]).toMatchObject({ type: "message.end", messageId: "m1" });

    const started = toolsOf(feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "pnpm test" } }));
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      id: "c1",
      botId: BOT,
      messageId: "m1",
      name: "bash",
      class: "activity",
      summary: "bash: pnpm test",
      status: "running",
    });

    const finished = toolsOf(
      feed(m, {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [text("all green")], details: undefined },
        isError: false,
      }),
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ status: "ok", output: "all green", endedAt: 5_000 });
  });

  it("copies a model-written title onto intent for bash, ssh, run_subagent and MCP", () => {
    expect(toolIntentFromArgs("bash", { command: "pnpm test", title: "跑一遍测试" })).toBe("跑一遍测试");
    expect(toolIntentFromArgs("ssh", { host: "dev", command: "uptime", title: "看负载" })).toBe("看负载");
    expect(toolIntentFromArgs("run_subagent", { task: "调研", title: "查文档" })).toBe("查文档");
    expect(toolIntentFromArgs("mcp__docs__search", { q: "x", title: "搜文档" })).toBe("搜文档");
    expect(toolIntentFromArgs("read", { path: "a.ts", title: "看配置" })).toBeUndefined();
    expect(toolIntentFromArgs("bash", { command: "ls", title: "   " })).toBeUndefined();
    expect(toolIntentFromArgs("bash", { command: "ls" })).toBeUndefined();
    const long = "正在处理一件非常非常长的事情还没有做完呢吧";
    expect(Array.from(long).length).toBeGreaterThan(TOOL_INTENT_MAX_CHARS);
    expect(toolIntentFromArgs("bash", { command: "ls", title: long })).toBe(
      Array.from(long).slice(0, TOOL_INTENT_MAX_CHARS).join(""),
    );
  });

  it("drops the trailing sentence marks the UI adds itself", () => {
    for (const title of ["跑一遍测试…", "跑一遍测试...", "跑一遍测试…。", "跑一遍测试。", "跑一遍测试."]) {
      expect(toolIntentFromArgs("bash", { command: "ls", title })).toBe("跑一遍测试");
    }
    // Nothing left once the marks are gone, so the status line falls back to its own phrase.
    expect(toolIntentFromArgs("bash", { command: "ls", title: "…" })).toBeUndefined();
    expect(toolIntentFromArgs("bash", { command: "ls", title: "。。。" })).toBeUndefined();
    // Interior dots belong to the words, not the sentence ending.
    expect(toolIntentFromArgs("bash", { command: "ls", title: "升级到 v1.0" })).toBe("升级到 v1.0");
  });

  it("attaches intent on tool_execution_start and keeps it through finish", () => {
    const m = mapper();
    feed(m, { type: "message_start", message: assistant({ content: [toolCall("c1", "bash", { command: "pnpm test", title: "跑一遍测试" })] }) });
    feed(m, { type: "message_end", message: assistant({ content: [toolCall("c1", "bash", { command: "pnpm test", title: "跑一遍测试" })] }) });
    const started = toolsOf(
      feed(m, {
        type: "tool_execution_start",
        toolCallId: "c1",
        toolName: "bash",
        args: { command: "pnpm test", title: "跑一遍测试" },
      }),
    );
    expect(started[0]).toMatchObject({ summary: "bash: pnpm test", intent: "跑一遍测试", status: "running" });
    const finished = toolsOf(
      feed(m, {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [text("ok")], details: undefined },
        isError: false,
      }),
    );
    expect(finished[0]).toMatchObject({ status: "ok", intent: "跑一遍测试" });
  });

  it("widens a helper step's output with the steps it reported", () => {
    const m = mapper();
    const call = toolCall("c1", "run_subagent", { task: "调研" });
    feed(m, { type: "message_start", message: assistant({ content: [call] }) });
    feed(m, { type: "message_end", message: assistant({ content: [call] }) });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "run_subagent", args: { task: "调研" } });
    recordSubagentStep("c1", "读 a.ts");
    recordSubagentStep("c1", "跑 pnpm test");
    const [view] = toolsOf(
      feed(m, {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "run_subagent",
        result: { content: [text("结论")], details: undefined },
        isError: false,
      }),
    );
    expect(view?.status).toBe("ok");
    expect(view?.output).toBe("结论\n\n—— 子任务进展（2 步）——\n读 a.ts\n跑 pnpm test");
  });

  it("marks edit as deliverable", () => {
    const m = mapper();
    const call = toolCall("c1", "edit", { path: "src/a.ts" });
    feed(m, { type: "message_start", message: assistant({ content: [call] }) });
    feed(m, { type: "message_end", message: assistant({ content: [call] }) });
    const [view] = toolsOf(feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "edit", args: { path: "src/a.ts" } }));
    expect(view?.class).toBe("deliverable");
    expect(view?.summary).toBe("edit: src/a.ts");
  });

  it("tells a running generate_image how many pictures it asked for and their shape", () => {
    const start = (args: unknown) =>
      toolsOf(feed(mapper(), { type: "tool_execution_start", toolCallId: "c1", toolName: "generate_image", args }))[0];
    expect(start({ prompt: "林夏", count: 4, aspect: "9:16" })?.pictures).toEqual({ count: 4, aspect: "9:16" });
    expect(start({ prompt: "林夏" })?.pictures).toEqual({ count: 1, aspect: "1:1" });
    expect(start({ prompt: "林夏", count: 9 })?.pictures).toEqual({ count: 4, aspect: "1:1" });
    const [other] = toolsOf(feed(mapper(), { type: "tool_execution_start", toolCallId: "c2", toolName: "edit", args: { path: "a" } }));
    expect(other).not.toHaveProperty("pictures");
  });

  it("re-emits the owning assistant message.end with generate_image attachments", () => {
    const m = mapper();
    const call = toolCall("c1", "generate_image", { prompt: "一只猫" });
    feed(m, { type: "message_start", message: assistant({ content: [call] }) });
    feed(m, { type: "message_end", message: assistant({ content: [call] }) });
    feed(m, {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "generate_image",
      args: { prompt: "一只猫" },
    });
    const events = feed(m, {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "generate_image",
      result: {
        content: [text("已生成图片：/api/v1/media/cat.png")],
        details: {
          attachment: { kind: "image", url: "/api/v1/media/cat.png", name: "cat.png", mimeType: "image/png" },
        },
      },
      isError: false,
    });
    const ended = events.filter((event) => event.type === "message.end");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      type: "message.end",
      messageId: "m1",
      message: {
        id: "m1",
        attachments: [{ kind: "image", url: "/api/v1/media/cat.png", name: "cat.png", mimeType: "image/png" }],
      },
    });
  });

  it("merges an attachments array in order, keeps what made each picture, and de-duplicates it", () => {
    const m = mapper();
    const call = toolCall("c1", "generate_image", { prompt: "一只猫" });
    feed(m, { type: "message_start", message: assistant({ content: [call] }) });
    feed(m, { type: "message_end", message: assistant({ content: [call] }) });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "generate_image", args: call.arguments });
    const first = { kind: "image" as const, url: "/api/v1/media/a.png", generated: { toolCallId: "c1", prompt: "一只猫", model: "gpt-image-2" } };
    const second = { kind: "image" as const, url: "/api/v1/media/b.png", generated: { toolCallId: "c1", prompt: "一只猫" } };
    const events = feed(m, {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "generate_image",
      result: { content: [text("已生成 2 张图片")], details: { attachments: [first, second, first] } },
      isError: false,
    });
    expect(events.find((event) => event.type === "message.end")).toMatchObject({
      message: { attachments: [first, second] },
    });
  });

  it("reports an error result as error", () => {
    const m = mapper();
    feed(m, { type: "message_start", message: assistant() });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "false" } });
    const [view] = toolsOf(
      feed(m, {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [text("exit code 1")] },
        isError: true,
      }),
    );
    expect(view?.status).toBe("error");
  });

  it("reports an aborted tool result as cancelled", () => {
    const m = mapper();
    feed(m, { type: "message_start", message: assistant() });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 10" } });
    const [view] = toolsOf(
      feed(m, {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [text("Operation aborted")] },
        isError: true,
      }),
    );
    expect(view?.status).toBe("cancelled");
  });

  it("turns message_user into a stable assistant bubble without a tool card", () => {
    const m = mapper();
    const call = toolCall("say-1", "message_user", { text: "先汇报一下进度" });
    const message = assistant({ content: [call] });
    feed(m, { type: "message_start", message });
    feed(m, { type: "message_end", message });
    const started = feed(m, {
      type: "tool_execution_start",
      toolCallId: "say-1",
      toolName: "message_user",
      args: { text: "先汇报一下进度" },
    });
    expect(started).toEqual([
      {
        type: "message.start",
        message: { id: "say:say-1", botId: BOT, role: "assistant", text: "先汇报一下进度", createdAt: 1_000 },
      },
      {
        type: "message.end",
        botId: BOT,
        messageId: "say:say-1",
        message: { id: "say:say-1", botId: BOT, role: "assistant", text: "先汇报一下进度", createdAt: 1_000 },
      },
    ]);
    expect(feed(m, {
      type: "tool_execution_end",
      toolCallId: "say-1",
      toolName: "message_user",
      result: { content: [{ type: "text", text: "已发送" }] },
      isError: false,
    })).toEqual([]);
  });

  it("turns ask_bot into an origin-bot bubble and keeps the tool update", () => {
    const m = mapper();
    const call = toolCall("a1", "ask_bot", { bot: "bob", message: "在吗" });
    const message = assistant({ content: [call] });
    feed(m, { type: "message_start", message });
    feed(m, { type: "message_end", message });
    const started = feed(m, {
      type: "tool_execution_start",
      toolCallId: "a1",
      toolName: "ask_bot",
      args: { bot: "bob", message: "在吗" },
    });
    expect(started[0]).toEqual({
      type: "message.start",
      message: {
        id: "ask-out:a1",
        botId: BOT,
        role: "assistant",
        text: "在吗",
        origin: "bot",
        fromBotId: "bob",
        createdAt: 1_000,
      },
    });
    expect(started[1]).toMatchObject({
      type: "message.end",
      botId: BOT,
      messageId: "ask-out:a1",
      message: { id: "ask-out:a1", origin: "bot", fromBotId: "bob", text: "在吗" },
    });
    expect(started[2]?.type).toBe("tool.update");
    if (started[2]?.type === "tool.update") {
      expect(started[2].tool).toMatchObject({ name: "ask_bot", summary: "询问 bob", status: "running" });
    }
  });

  it("does not turn message_room into a private bubble or tool card", () => {
    const m = mapper();
    const call = toolCall("r1", "message_room", { room: "team", text: "群里见" });
    const message = assistant({ content: [call] });
    feed(m, { type: "message_start", message });
    feed(m, { type: "message_end", message });
    expect(feed(m, {
      type: "tool_execution_start",
      toolCallId: "r1",
      toolName: "message_room",
      args: { room: "team", text: "群里见" },
    })).toEqual([]);
    expect(feed(m, {
      type: "tool_execution_end",
      toolCallId: "r1",
      toolName: "message_room",
      result: { content: [{ type: "text", text: "已发送到 协作" }] },
      isError: false,
    })).toEqual([]);
  });

  it("cancels tools that never started when the turn is aborted", () => {
    const m = mapper();
    const first = toolCall("c1", "bash", { command: "sleep 10" });
    const second = toolCall("c2", "read", { path: "a.txt" });
    const message = assistant({ content: [first, second] });
    feed(m, { type: "message_start", message });
    feed(m, { type: "message_end", message });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 10" } });

    const events = feed(m, {
      type: "agent_end",
      messages: [assistant({ stopReason: "aborted", content: [first, second] })],
      willRetry: false,
    });
    const tools = toolsOf(events);
    expect(tools.map((tool) => [tool.id, tool.status])).toEqual([
      ["c1", "cancelled"],
      ["c2", "cancelled"],
    ]);
    expect(tools[1]?.summary).toBe("read: a.txt");
    // Idempotent: a second flush must not re-emit.
    expect(m.flushCancelledTools()).toEqual([]);
  });

  it("truncates long tool output to the protocol cap", () => {
    const m = mapper();
    feed(m, { type: "message_start", message: assistant() });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "yes" } });
    const [view] = toolsOf(
      feed(m, {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        result: { content: [text("x".repeat(10_000))] },
        isError: false,
      }),
    );
    expect(view?.output?.length).toBe(MAX_TOOL_OUTPUT_CHARS);
    expect(view?.output?.endsWith("(truncated)")).toBe(true);
  });

  it("streams partial tool output on tool_execution_update", () => {
    const m = mapper();
    feed(m, { type: "message_start", message: assistant() });
    feed(m, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "make" } });
    const [view] = toolsOf(
      feed(m, {
        type: "tool_execution_update",
        toolCallId: "c1",
        toolName: "bash",
        args: { command: "make" },
        partialResult: { content: [text("compiling…")] },
      }),
    );
    expect(view).toMatchObject({ status: "running", output: "compiling…" });
  });
});

describe("events: helpers", () => {
  it("truncateToolOutput keeps short text and caps long text", () => {
    expect(truncateToolOutput("short")).toBe("short");
    expect(truncateToolOutput("y".repeat(MAX_TOOL_OUTPUT_CHARS + 1))).toHaveLength(MAX_TOOL_OUTPUT_CHARS);
  });
});

describe("events: usage", () => {
  it("extracts pi-ai usage on assistant message_end", () => {
    const recorded: AssistantUsage[] = [];
    let counter = 0;
    const m = createEventMapper({
      botId: BOT,
      now: () => 5_000,
      newId: () => `m${(counter += 1)}`,
      onUsage: (usage) => recorded.push(usage),
    });
    const message = assistant({
      content: [text("ok")],
      model: "deepseek-flash",
      usage: {
        input: 11,
        output: 7,
        cacheRead: 3,
        cacheWrite: 0,
        totalTokens: 21,
        cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
      },
    });
    feed(m, { type: "message_start", message: assistant({ content: [] }) });
    feed(m, { type: "message_end", message });
    expect(recorded).toEqual([
      {
        botId: BOT,
        model: "deepseek/deepseek-flash",
        turns: 1,
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        costUsd: 0.3,
      },
    ]);
    expect(usageFromAssistantMessage(BOT, message).costUsd).toBe(0.3);
  });

  it("records cache warming and compaction spend as zero-turn usage", () => {
    const recorded: AssistantUsage[] = [];
    const m = createEventMapper({ botId: BOT, now: () => 5_000, onUsage: (usage) => recorded.push(usage) });
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 900,
      cacheWrite: 50,
      totalTokens: 952,
      cost: { input: 0, output: 0, cacheRead: 0.01, cacheWrite: 0.02, total: 0.03 },
    };
    // Compaction before any turn has no model to attribute to.
    feed(m, {
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", firstKeptEntryId: "e1", tokensBefore: 1000, usage },
      aborted: false,
      willRetry: false,
    });
    expect(recorded).toEqual([]);
    feed(m, {
      type: "entry_appended",
      entry: {
        type: "usage",
        id: "u1",
        parentId: null,
        timestamp: "2026-10-29T00:00:00.000Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-5",
        usage,
      },
    });
    feed(m, { type: "message_end", message: assistant({ content: [text("ok")], model: "deepseek-flash" }) });
    feed(m, {
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", firstKeptEntryId: "e1", tokensBefore: 1000, usage },
      aborted: false,
      willRetry: false,
    });
    expect(recorded.map((item) => [item.model, item.turns, item.cacheWriteTokens])).toEqual([
      ["anthropic/claude-sonnet-5", 0, 50],
      ["deepseek/deepseek-flash", 1, 0],
      ["deepseek/deepseek-flash", 0, 50],
    ]);
  });
});

describe("events: steer prefix", () => {
  it("never surfaces the injection marker on user messages", () => {
    const m = mapper();
    const user = { role: "user" as const, content: `${STEER_PREFIX}改用 JWT`, timestamp: 7_000 };
    const started = feed(m, { type: "message_start", message: user });
    expect(started[0]).toMatchObject({
      type: "message.start",
      message: { text: "改用 JWT" },
    });
    const ended = feed(m, { type: "message_end", message: user });
    expect(ended[0]).toMatchObject({
      type: "message.end",
      message: { text: "改用 JWT" },
    });
  });

  it("summarises pibot tools in Chinese", () => {
    expect(
      summarizeToolCall("update_routine", {
        action: "create",
        at: "2026-10-29 09:00",
        prompt: "检查部署",
      }),
    ).toBe("定时任务 2026-10-29 09:00：检查部署");
  });
});

describe("stripImagePlaceholders", () => {
  const hint = "[Image: original 1320x2868, displayed at 921x2000. Multiply coordinates by 1.43 to map to original image.]";

  it("drops the coordinate hint pi adds for an image", () => {
    const text = `我们现在的太丑了 学习一下 第二张图\n\n${hint}\n${hint}`;
    expect(stripImagePlaceholders(text)).toBe("我们现在的太丑了 学习一下 第二张图");
  });

  it("leaves an image-only message empty instead of showing machine text", () => {
    expect(stripImagePlaceholders(hint)).toBe("");
  });

  it("keeps text that mentions an image", () => {
    const text = "看这张图 [Image: 截图] 有问题";
    expect(stripImagePlaceholders(text)).toBe(text);
  });

  it("drops pi's convert and omit hints too, and leaves the owner's text exactly as sent", () => {
    const sent = "第一段\n\n\n第二段  \n结尾";
    const echoed = `${sent}\n\n[Image converted from image/heic to image/png.]\n${hint}\n[Image omitted: could not be resized below the inline image size limit.]`;
    expect(stripImagePlaceholders(echoed)).toBe(sent);
    expect(stripImagePlaceholders(`\n\n${hint}`)).toBe("");
  });
});
