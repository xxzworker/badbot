import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, type ContextEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { pruneStalePageState, pruneStaleToolOutput, STALE_PAGE_STATE_NOTE, TOOL_OUTPUT_MIN_CHARS } from "./context-pruning.js";
import { sessionFilePath } from "./paths.js";
import { textToolResult } from "./tools/result.js";

type ContextMessage = ContextEvent["messages"][number];

const page = "- link \"示例\" [ref=e12]\n".repeat(60);

function user(text: string): ContextMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0 };
}

function result(toolName: string, text: string, isError = false): ContextMessage {
  return {
    role: "toolResult",
    toolCallId: `${toolName}-${String(text.length)}`,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: 0,
  };
}

function textOf(message: ContextMessage | undefined): string {
  if (message === undefined || !("content" in message) || !Array.isArray(message.content)) return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function big(summary: string, details?: Record<string, unknown>): ContextMessage {
  const text = `${summary}\n${"-".repeat(TOOL_OUTPUT_MIN_CHARS)}`;
  const message: ContextMessage = {
    role: "toolResult",
    toolCallId: `id-${String(text.length)}-${summary.slice(0, 6)}`,
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
  };
  return details === undefined ? message : ({ ...message, details } as ContextMessage);
}

describe("pruneStaleToolOutput", () => {
  it("points at the spilled file instead of resending a huge older result", () => {
    const messages = [user("跑一下构建"), big("构建日志", { fullOutputPath: "/tmp/pibot-bash-1.log" }), user("继续")];
    const pruned = pruneStaleToolOutput(messages);
    expect(textOf(pruned?.[1])).toContain("/tmp/pibot-bash-1.log");
    expect(textOf(pruned?.[1])).toContain("共");
    expect(textOf(messages[1]).length).toBeGreaterThan(TOOL_OUTPUT_MIN_CHARS);
  });

  it("finds the path the ssh tool writes into the text", () => {
    const text = `（输出过长，只保留最后 30000 个字符；全文 51234 字符在 /var/folders/x/pibot-ssh-a1.log）\n${"z".repeat(TOOL_OUTPUT_MIN_CHARS)}`;
    const messages = [user("远程构建"), result("ssh", text), user("然后呢")];
    const pruned = pruneStaleToolOutput(messages);
    expect(textOf(pruned?.[1])).toContain("/var/folders/x/pibot-ssh-a1.log");
  });

  it("finds the path the output cut writes into the text", () => {
    const text = `${"1\n".repeat(40)}[省略了第 41～2940 行（共 3000 行、13892 字符），全文在 /tmp/pibot-out-b2.log。用 read 的 offset/limit 或 grep -n 取需要的部分。]\n${"z".repeat(TOOL_OUTPUT_MIN_CHARS)}`;
    const messages = [user("跑测试"), result("bash", text), user("然后呢")];
    expect(textOf(pruneStaleToolOutput(messages)?.[1])).toContain("全文在 /tmp/pibot-out-b2.log，");
  });

  it("leaves big results with no file to point at, errors and the current run alone", () => {
    const noPath = [user("跑一下"), big("没有落盘"), user("继续")];
    expect(pruneStaleToolOutput(noPath)).toBeUndefined();

    const failed = [user("跑一下"), { ...big("失败", { fullOutputPath: "/tmp/x.log" }), isError: true }, user("继续")];
    expect(pruneStaleToolOutput(failed)).toBeUndefined();

    const current = [user("跑一下"), big("正在跑", { fullOutputPath: "/tmp/y.log" })];
    expect(pruneStaleToolOutput(current)).toBeUndefined();
  });
});

describe("pruneStalePageState", () => {
  it("trims large browser results of earlier runs and keeps the current run intact", () => {
    const messages = [
      user("打开 example.com"),
      result("mcp__browser__browser_snapshot", page),
      result("mcp__browser__browser_click", "Clicked"),
      user("再看看定价页"),
      result("mcp__browser__browser_snapshot", page),
    ];
    const pruned = pruneStalePageState(messages);
    expect(textOf(pruned?.[1])).toBe(STALE_PAGE_STATE_NOTE);
    expect(textOf(pruned?.[2])).toBe("Clicked");
    expect(textOf(pruned?.[4])).toBe(page);
    expect(textOf(messages[1])).toBe(page);
  });

  it("leaves other tools, errors and a single run alone", () => {
    const earlier = [
      user("读一下文件"),
      result("read", page),
      result("mcp__browser__browser_snapshot", page, true),
      result("mcp__docs__search", page),
      user("继续"),
    ];
    expect(pruneStalePageState(earlier)).toBeUndefined();
    expect(pruneStalePageState([user("打开网页"), result("mcp__browser__browser_snapshot", page)])).toBeUndefined();
  });

  it("matches the browser tools whatever the server id is", () => {
    const pruned = pruneStalePageState([
      user("a"),
      result("mcp__playwright__browser_navigate", page),
      user("b"),
    ]);
    expect(textOf(pruned?.[1])).toBe(STALE_PAGE_STATE_NOTE);
  });
});

describe("context pruning in a real session", () => {
  const dataDirs: string[] = [];
  afterEach(() => {
    for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
  });

  it("sends the next run a trimmed snapshot and keeps the transcript whole", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-context-pruning-"));
    dataDirs.push(dataDir);
    const snapshot = defineTool({
      name: "mcp__browser__browser_snapshot",
      label: "snapshot",
      description: "page snapshot",
      parameters: Type.Object({}),
      execute: async () => textToolResult(page),
    });
    let seen: TranscriptContext | undefined;
    setFakeProviderResponses([
      fauxAssistantMessage([fauxText("我看看"), fauxToolCall("mcp__browser__browser_snapshot", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("看过了"),
      (context) => {
        seen = context;
        return fauxAssistantMessage("好的");
      },
    ]);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [snapshot] });
    await session.prompt("打开 example.com");
    await session.prompt("再说一次");
    await session.dispose();

    const results = (seen?.messages ?? []).filter((message) => message.role === "toolResult");
    expect(results).toHaveLength(1);
    expect(textOf(results[0])).toBe(STALE_PAGE_STATE_NOTE);
    expect(readFileSync(sessionFilePath(dataDir, "main"), "utf8")).toContain("[ref=e12]");
  });
});
