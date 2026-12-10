import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession, type BotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { ApprovalGate } from "./exec/gate.js";
import { readHistory } from "./history.js";
import { sessionFilePath } from "./paths.js";
import { INTERRUPTED_TOOL_RESULT_TEXT } from "./session-events.js";
import { openDb } from "./store/db.js";
import { migrate } from "./store/migrations.js";
import { ApprovalsRepo } from "./store/approvals-repo.js";
import { closeQuietly } from "./store/test-helpers.js";
import { ASK_USER_OPEN_RESULT, createAskUserGate, createAskUserTool } from "./tools/ask-user.js";
import { memoryCardsRepo } from "./store/test-helpers.js";
import { textToolResult } from "./tools/result.js";

/**
 * What an interruption actually leaves in the transcript, and what the owner and the model see
 * next. Every case runs the real pi agent session with the offline faux model, so the JSONL is
 * the same one a live bot writes; nothing here needs a network or an API key.
 */

const dataDirs: string[] = [];
afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

function newDataDir(name: string): string {
  const dataDir = mkdtempSync(join(tmpdir(), `pibot-${name}-`));
  dataDirs.push(dataDir);
  return dataDir;
}

interface SessionEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  customType?: string;
  message?: {
    role?: string;
    stopReason?: string;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    content?: unknown;
  };
}

function sessionEntries(file: string): SessionEntry[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as SessionEntry);
}

function toolResults(file: string): Array<{ toolCallId: string; isError: boolean; text: string }> {
  return sessionEntries(file).flatMap((entry) => {
    const message = entry.message;
    if (entry.type !== "message" || message?.role !== "toolResult") return [];
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .flatMap((block: { type?: string; text?: string }) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
      .join("\n");
    return [{ toolCallId: message.toolCallId ?? "", isError: message.isError === true, text }];
  });
}

const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Add a transcript entry by hand, as an older pibot (or a crash before the repair) left it. */
function appendEntry(file: string, message: Record<string, unknown>): void {
  const entries = sessionEntries(file);
  const parent = entries.at(-1);
  const entry = {
    type: "message",
    id: `hand-${String(entries.length)}`,
    parentId: parent?.id ?? null,
    timestamp: new Date().toISOString(),
    message,
  };
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/** A tool whose run the test ends itself, like a stalled ssh command. */
function gatedTool(name: string): { tool: ToolDefinition; started: Promise<void>; release(): void } {
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tool = defineTool({
    name,
    label: name,
    description: "waits until the test releases it",
    parameters: Type.Object({}),
    async execute() {
      start();
      await gate;
      return textToolResult(`${name} finished`);
    },
  });
  return { tool, started, release: () => release() };
}

/** A tool that keeps running until the run is aborted, then stops like a killed process. */
function abortAwareTool(name: string): { tool: ToolDefinition; started: Promise<void> } {
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const tool = defineTool({
    name,
    label: name,
    description: "runs until aborted",
    parameters: Type.Object({}),
    async execute(_id: string, _params: unknown, signal: AbortSignal | undefined) {
      start();
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => {
          resolve();
        });
      });
      throw new Error("aborted");
    },
  });
  return { tool, started };
}

async function startSession(
  dataDir: string,
  tools: ToolDefinition[],
  replies: Parameters<typeof setFakeProviderResponses>[0],
): Promise<BotSession> {
  registerFakeProvider();
  setFakeProviderResponses(replies);
  return createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools });
}

const oneToolCall = (name: string, id: string) =>
  fauxAssistantMessage([fauxToolCall(name, {} as JsonObject, { id })], { stopReason: "toolUse" });

describe("a private turn cut off mid-tool", () => {
  it("leaves the tool call unanswered while the tool outlives the abort", async () => {
    const dataDir = newDataDir("interrupt-hang");
    const gated = gatedTool("ssh");
    const session = await startSession(dataDir, [gated.tool], [oneToolCall("ssh", "c1"), fauxAssistantMessage("完成")]);
    const file = sessionFilePath(dataDir, "main");
    const turn = session.prompt("检查机器");
    await gated.started;
    void session.abort();
    await tick(50);
    // Nothing answered the call yet: this is what a process exit freezes on disk.
    expect(toolResults(file)).toEqual([]);
    const entries = sessionEntries(file);
    expect(entries.filter((entry) => entry.message?.role === "assistant").at(-1)?.message?.stopReason).toBe("toolUse");

    // A tool that comes back anyway still gets its result written, even after the abort.
    gated.release();
    await turn.catch(() => undefined);
    await session.dispose();
    expect(toolResults(file)).toEqual([{ toolCallId: "c1", isError: false, text: "ssh finished" }]);
  }, 20_000);

  it("leaves every call of a parallel batch unanswered while one tool runs", async () => {
    const dataDir = newDataDir("interrupt-parallel");
    const gated = gatedTool("ssh");
    const quick = defineTool({
      name: "quick",
      label: "quick",
      description: "answers at once",
      parameters: Type.Object({}),
      async execute() {
        return textToolResult("quick done");
      },
    });
    registerFakeProvider();
    setFakeProviderResponses([
      fauxAssistantMessage(
        [fauxToolCall("quick", {} as JsonObject, { id: "q1" }), fauxToolCall("ssh", {} as JsonObject, { id: "s1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("完成"),
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [quick, gated.tool],
    });
    const file = sessionFilePath(dataDir, "main");
    const turn = session.prompt("两个都跑");
    await gated.started;
    await tick(30);
    void session.abort();
    await tick(50);
    // The finished sibling waits behind the running one, so an exit here loses both.
    expect(toolResults(file)).toEqual([]);

    gated.release();
    await turn.catch(() => undefined);
    await session.dispose();
    expect(toolResults(file)).toHaveLength(2);
  }, 20_000);

  it("answers a tool that honors the abort signal", async () => {
    const dataDir = newDataDir("interrupt-signal");
    const aware = abortAwareTool("ssh");
    const session = await startSession(dataDir, [aware.tool], [oneToolCall("ssh", "c1"), fauxAssistantMessage("完成")]);
    const turn = session.prompt("检查机器");
    await aware.started;
    await session.abort();
    await turn.catch(() => undefined);
    await session.dispose();

    expect(toolResults(sessionFilePath(dataDir, "main"))).toEqual([{ toolCallId: "c1", isError: true, text: "aborted" }]);
    expect(readHistory({ botId: "main", dataDir }).tools.at(-1)?.status).toBe("cancelled");
  }, 20_000);
});

describe("actions that answer the tool instead of abandoning it", () => {
  it("skipping a waiting approval card returns a refusal to the model", async () => {
    const dataDir = newDataDir("interrupt-approval");
    const db = openDb(":memory:");
    migrate(db);
    const gate = new ApprovalGate({
      repo: new ApprovalsRepo(db),
      security: () => ({ approvalMode: "every", dangerousCommands: [], approvalTimeoutSec: 30 }),
      now: () => Date.now(),
    });
    const tool = defineTool({
      name: "ssh",
      label: "ssh",
      description: "asks before running",
      parameters: Type.Object({}),
      async execute() {
        await gate.ensure("main", "systemctl restart pibot", "危险命令需要确认");
        return textToolResult("ran");
      },
    });
    try {
      const session = await startSession(dataDir, [tool], [oneToolCall("ssh", "a1"), fauxAssistantMessage("完成")]);
      const turn = session.prompt("重启服务");
      await tick(100);
      expect(toolResults(sessionFilePath(dataDir, "main"))).toEqual([]);
      expect(gate.skipPending("main")).toBe(1);
      await turn;
      await session.dispose();

      const results = toolResults(sessionFilePath(dataDir, "main"));
      expect(results).toHaveLength(1);
      expect(results[0]?.toolCallId).toBe("a1");
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.text).toContain("没有执行");
    } finally {
      closeQuietly(db);
    }
  }, 20_000);

  it("ends the turn on ask_user with the open-card note as its result", async () => {
    const dataDir = newDataDir("interrupt-ask");
    const gate = createAskUserGate({ repo: memoryCardsRepo() });
    const tool = createAskUserTool({ botId: "main", gate });
    registerFakeProvider();
    setFakeProviderResponses([
      fauxAssistantMessage([fauxToolCall("ask_user", { question: "选哪个", options: ["A", "B"] } as JsonObject, { id: "u1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("不该走到这一步"),
    ]);
    const session = await createPiBotSession({ botId: "main", dataDir, model: "fake/echo", tools: [tool] });
    await session.prompt("问我");
    await session.dispose();

    expect(toolResults(sessionFilePath(dataDir, "main"))).toEqual([
      { toolCallId: "u1", isError: false, text: ASK_USER_OPEN_RESULT },
    ]);
    expect(readFileSync(sessionFilePath(dataDir, "main"), "utf8")).not.toContain("不该走到这一步");
  }, 20_000);

  it("returns the message of a tool that throws", async () => {
    const dataDir = newDataDir("interrupt-throw");
    const tool = defineTool({
      name: "boom",
      label: "boom",
      description: "throws",
      parameters: Type.Object({}),
      async execute() {
        throw new Error("坏掉了");
      },
    });
    const session = await startSession(dataDir, [tool], [oneToolCall("boom", "b1"), fauxAssistantMessage("完成")]);
    await session.prompt("跑");
    await session.dispose();

    expect(toolResults(sessionFilePath(dataDir, "main"))).toEqual([{ toolCallId: "b1", isError: true, text: "坏掉了" }]);
  }, 20_000);
});

/** A local OpenAI-compatible endpoint that records each request body. */
function scriptedEndpoint(): Promise<{
  url: string;
  bodies: Array<{ messages?: unknown }>;
  close(): void;
}> {
  const bodies: Array<{ messages?: unknown }> = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: unknown });
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [
        { delta: { role: "assistant", content: "接着做" }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ]) {
        response.write(
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...choice }] })}\n\n`,
        );
      }
      response.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${String(port)}/v1`,
        bodies,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}

/** Cut the process off mid-tool: the file as a restart would find it. */
async function crashedSession(name: string): Promise<{ dataDir: string; file: string }> {
  const dataDir = newDataDir(name);
  const gated = gatedTool("ssh");
  const session = await startSession(dataDir, [gated.tool], [oneToolCall("ssh", "c1"), fauxAssistantMessage("完成")]);
  const turn = session.prompt("检查机器");
  await gated.started;
  await tick(20);
  const file = sessionFilePath(dataDir, "main");
  const crashed = join(dataDir, "crashed.jsonl");
  copyFileSync(file, crashed);
  const abort = session.abort();
  gated.release();
  await turn.catch(() => undefined);
  await abort.catch(() => undefined);
  await session.dispose();
  return { dataDir, file: crashed };
}

describe("restarting on a session a tool ran through", () => {
  it("answers the unanswered tail call once, so the model is not told 'No result provided'", async () => {
    const { dataDir, file: crashed } = await crashedSession("interrupt-crash");
    expect(toolResults(crashed)).toEqual([]);

    const endpoint = await scriptedEndpoint();
    try {
      const session = await createPiBotSession({
        botId: "main",
        dataDir,
        model: "custom/m",
        custom: { baseUrl: endpoint.url, modelId: "m" },
        getApiKey: () => "test-key-local",
        sessionFile: crashed,
        systemPrompt: "t",
      });
      await session.prompt("继续");
      await session.dispose();

      expect(toolResults(crashed)).toEqual([
        { toolCallId: "c1", isError: true, text: INTERRUPTED_TOOL_RESULT_TEXT },
      ]);
      // The card still reads "cancelled": the tool was cut off, not failed.
      copyFileSync(crashed, sessionFilePath(dataDir, "main"));
      expect(readHistory({ botId: "main", dataDir }).tools.at(-1)?.status).toBe("cancelled");
      const body = JSON.stringify(endpoint.bodies[0]?.messages);
      expect(body).toContain(INTERRUPTED_TOOL_RESULT_TEXT);
      expect(body).not.toContain("No result provided");
      // Written once: a second load finds the call answered and adds nothing.
      const sessionAgain = await createPiBotSession({
        botId: "main",
        dataDir,
        model: "custom/m",
        custom: { baseUrl: endpoint.url, modelId: "m" },
        getApiKey: () => "test-key-local",
        sessionFile: crashed,
        systemPrompt: "t",
      });
      await sessionAgain.dispose();
      expect(toolResults(crashed)).toHaveLength(1);
    } finally {
      endpoint.close();
    }
  }, 30_000);

  it("does not answer the calls of an aborted assistant message pi never replays", async () => {
    const { dataDir, file: crashed } = await crashedSession("interrupt-crash-aborted");
    appendEntry(crashed, {
      role: "assistant",
      content: [{ type: "toolCall", id: "late", name: "ssh", arguments: {} }],
      api: "faux",
      provider: "fake",
      model: "echo",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "aborted",
      timestamp: Date.now(),
    });

    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "custom/m",
      custom: { baseUrl: "http://127.0.0.1:1/v1", modelId: "m" },
      getApiKey: () => "test-key-local",
      sessionFile: crashed,
      systemPrompt: "t",
    });
    await session.dispose();

    expect(toolResults(crashed)).toEqual([]);
  }, 20_000);

  it("leaves an orphan that already has a later owner message to pi's own synthesis", async () => {
    const { dataDir, file: crashed } = await crashedSession("interrupt-crash-late");
    expect(toolResults(crashed)).toEqual([]);
    appendEntry(crashed, { role: "user", content: [{ type: "text", text: "还在吗" }], timestamp: Date.now() });

    const endpoint = await scriptedEndpoint();
    try {
      const session = await createPiBotSession({
        botId: "main",
        dataDir,
        model: "custom/m",
        custom: { baseUrl: endpoint.url, modelId: "m" },
        getApiKey: () => "test-key-local",
        sessionFile: crashed,
        systemPrompt: "t",
      });
      await session.prompt("再来一次");
      await session.dispose();

      expect(toolResults(crashed)).toEqual([]);
      expect(JSON.stringify(endpoint.bodies[0]?.messages)).toContain("No result provided");
    } finally {
      endpoint.close();
    }
  }, 30_000);
});
