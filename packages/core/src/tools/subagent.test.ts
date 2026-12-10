import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { SUBAGENT_PROMPT_SECTION } from "../prompts.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiBotSession, type BotContextMessage, type BotSession } from "../bot-session.js";
import { registerFakeProvider } from "../fake-provider.js";
import type { AssistantUsage } from "../events.js";
import { UNARMED_PROMISE_CUSTOM_TYPE } from "../later-promise.js";
import { MODEL_FIRST_EVENT_MS, MODEL_STALL_ERROR } from "../model-stall.js";
import { OPEN_WORK_CUSTOM_TYPE } from "../open-work.js";
import { PLAN_REMINDER_CUSTOM_TYPE } from "../plan.js";
import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "../runtime-context.js";
import { PROGRESS_NUDGE_CUSTOM_TYPE } from "../session-events.js";
import { SKILLS_UPDATE_CUSTOM_TYPE } from "../skills-refresh.js";
import { progressLine } from "./subagent.js";
import { takeSubagentSteps } from "./subagent-steps.js";
import { textToolResult } from "./result.js";
import { enterRoomTurn } from "../rooms/turn-context.js";
import { subagentSessionFile } from "../paths.js";
import { resolveChildSettings, loadSubagentRoles, resolveSubagentRole } from "../subagent-roles.js";
import {
  BROWSER_SUBAGENT_BUSY_TEXT,
  BROWSER_SUBAGENT_DISABLED_TEXT,
  budgetParentContext,
  DESKTOP_SUBAGENT_BUSY_TEXT,
  DESKTOP_SUBAGENT_DISABLED_TEXT,
  createInProcessChildSession,
  createSubagentTool,
  createSubagentTools,
  sanitizeParentContext,
  SUBAGENT_ABORT_GRACE_MS,
  SUBAGENT_BUSY_TEXT,
  SUBAGENT_IMAGE_PLACEHOLDER,
  SUBAGENT_INHERITED_CONTEXT_NOTE,
  SUBAGENT_MAX_RESULT_CHARS,
  SUBAGENT_QUOTE_MAX_CHARS,
  SUBAGENT_SYSTEM_PROMPT,
  SUBAGENT_STEER_PREFIX,
  SUBAGENT_TRUNCATED_MARKER,
  type SubagentChild,
  type SubagentCreateChildInput,
} from "./subagent.js";

const dataDirs: string[] = [];
const sessions: BotSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dataDirs.push(dir);
  return dir;
}

/** A child whose prompt never settles until the test finishes it. */
interface DeferredChild extends SubagentChild {
  readonly prompts: string[];
  readonly steers: string[];
  aborted: boolean;
  disposed: boolean;
  finish(text: string): void;
  fail(error: Error): void;
}

function deferredChild(): DeferredChild {
  const prompts: string[] = [];
  const steers: string[] = [];
  // Settling before the tool reaches prompt() still counts, so tests need not count microtasks.
  let settle: { resolve: (text: string) => void; reject: (error: Error) => void } | undefined;
  const result = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  result.catch(() => undefined);
  const child: DeferredChild = {
    prompts,
    steers,
    aborted: false,
    disposed: false,
    prompt(text: string): Promise<string> {
      prompts.push(text);
      return result;
    },
    async abort(): Promise<void> {
      child.aborted = true;
      settle?.reject(new Error("aborted"));
    },
    async dispose(): Promise<void> {
      child.disposed = true;
    },
    async steer(text: string): Promise<void> {
      steers.push(text);
    },
    finish(text: string): void {
      settle?.resolve(text);
    },
    fail(error: Error): void {
      settle?.reject(error);
    },
  };
  return child;
}

async function waitUntil(ok: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50 && !ok(); attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function echoProbe() {
  return defineTool({
    name: "echo_probe",
    label: "探针",
    description: "测试用工具",
    parameters: Type.Object({}),
    async execute() {
      return textToolResult("ok");
    },
  });
}

/** A tool definition that must never reach the child. */
function nestedSubagentStub() {
  return defineTool({
    name: "run_subagent",
    label: "不该出现",
    description: "测试用：子会话里不应注册",
    parameters: Type.Object({}),
    async execute() {
      return textToolResult("nested");
    },
  });
}

describe("run_subagent tool", () => {
  it("does not dispatch a background child from a stopped turn", async () => {
    let starts = 0;
    const tool = createSubagentTool({
      botId: "subagent-stopped-background",
      createChild: async () => deferredChild(),
      startTask: async () => { starts += 1; return { id: "should-not-start" }; },
    });
    const stopped = new AbortController();
    stopped.abort();
    await expect(tool.execute("stopped", { task: "work", background: true }, stopped.signal, undefined, {} as never))
      .rejects.toThrow(/abort/i);
    expect(starts).toBe(0);
  });

  it("returns the child's final text and passes task + context", async () => {
    const child = deferredChild();
    const seen: { task: string; context?: string }[] = [];
    const tool = createSubagentTool({
      botId: "subagent-return",
      createChild: async (input) => {
        seen.push(input);
        return child;
      },
    });
    const pending = tool.execute("c1", { task: "查天气", context: "在北京" }, undefined, undefined, {} as never);
    await Promise.resolve();
    child.finish("晴，18 度");
    const result = await pending;

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ task: "查天气", context: "在北京" });
    expect(child.prompts[0]).toBe("任务：查天气\n\n背景：在北京");
    expect(result.content[0]).toMatchObject({ type: "text", text: "晴，18 度" });
    expect(child.disposed).toBe(true);
  });

  it("forwards child progress while the parent waits", async () => {
    const child = deferredChild();
    const seen: string[] = [];
    const tool = createSubagentTool({
      botId: "subagent-fg-progress",
      onProgress: (text) => seen.push(text),
      createChild: async (input) => {
        input.onProgress?.("正在使用 bash");
        return child;
      },
    });
    const pending = tool.execute("c1", { task: "查一下" }, undefined, undefined, {} as never);
    await Promise.resolve();
    expect(seen).toEqual(["正在使用 bash"]);
    child.finish("好了");
    await pending;
    // The same lines also land on the tool view, so the owner can read them after the helper is gone.
    expect(takeSubagentSteps("c1")).toEqual(["正在使用 bash"]);
  });

  it("truncates a long result with the Chinese marker", async () => {
    const child = deferredChild();
    const tool = createSubagentTool({ botId: "subagent-truncate", createChild: async () => child });
    const pending = tool.execute("c1", { task: "长报告" }, undefined, undefined, {} as never);
    await Promise.resolve();
    child.finish("字".repeat(SUBAGENT_MAX_RESULT_CHARS + 500));
    const result = await pending;
    const text = result.content[0];
    expect(text?.type).toBe("text");
    const value = text?.type === "text" ? text.text : "";
    expect(value.length).toBe(SUBAGENT_MAX_RESULT_CHARS + SUBAGENT_TRUNCATED_MARKER.length);
    expect(value.endsWith(SUBAGENT_TRUNCATED_MARKER)).toBe(true);
  });

  it("refuses a fifth concurrent child instead of throwing", async () => {
    const children: DeferredChild[] = [];
    const tool = createSubagentTool({
      botId: "subagent-busy",
      createChild: async () => {
        const child = deferredChild();
        children.push(child);
        return child;
      },
    });
    const running = ["一", "二", "三", "四"].map((task, index) =>
      tool.execute(`c${String(index + 1)}`, { task }, undefined, undefined, {} as never),
    );
    const fifth = await tool.execute("c5", { task: "五" }, undefined, undefined, {} as never);

    expect(fifth.content[0]).toMatchObject({ type: "text", text: SUBAGENT_BUSY_TEXT });
    expect(children).toHaveLength(4);

    for (const child of children) child.finish("完成");
    await Promise.all(running);
    // Slots are released again once the children settle.
    const sixth = tool.execute("c6", { task: "六" }, undefined, undefined, {} as never);
    await Promise.resolve();
    expect(children).toHaveLength(5);
    children[4]?.finish("六完成");
    expect((await sixth).content[0]).toMatchObject({ type: "text", text: "六完成" });
  });

  it("aborts and disposes the child when the parent turn is aborted", async () => {
    const child = deferredChild();
    const tool = createSubagentTool({ botId: "subagent-abort", createChild: async () => child });
    const controller = new AbortController();
    const pending = tool.execute("c1", { task: "慢任务" }, controller.signal, undefined, {} as never);
    await waitUntil(() => child.prompts.length === 1);
    expect(child.prompts).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toThrow("子任务已取消");
    expect(child.aborted).toBe(true);
    expect(child.disposed).toBe(true);
  });

  it("gives up on a child that never finishes starting, and closes it if it starts late", async () => {
    const child = deferredChild();
    let started: ((value: DeferredChild) => void) | undefined;
    const tool = createSubagentTool({
      botId: "subagent-stuck-start",
      timeoutMs: 1_000,
      createChild: () => new Promise<DeferredChild>((resolve) => {
        started = resolve;
      }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = tool.execute("c1", { task: "卡在启动" }, undefined, undefined, {} as never);
      const settled = expect(pending).rejects.toThrow("子任务超时");
      await vi.advanceTimersByTimeAsync(1_000 + SUBAGENT_ABORT_GRACE_MS);
      await settled;
    } finally {
      vi.useRealTimers();
    }
    started?.(child);
    await Promise.resolve();
    await Promise.resolve();
    expect(child.disposed).toBe(true);
    expect(child.prompts).toHaveLength(0);
  });

  it("reports a child failure as a short Chinese tool error", async () => {
    const child = deferredChild();
    const tool = createSubagentTool({ botId: "subagent-fail", createChild: async () => child });
    const pending = tool.execute("c1", { task: "会失败" }, undefined, undefined, {} as never);
    await Promise.resolve();
    child.fail(new Error("boom"));
    await expect(pending).rejects.toThrow("子任务失败：boom");
    expect(child.disposed).toBe(true);
  });

  it("forwards child progress into the background job", async () => {
    const child = deferredChild();
    const reports: string[] = [];
    const children: Array<{ task: string; onProgress?: (text: string) => void }> = [];
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "subagent-progress",
      createChild: async (input) => {
        children.push(input);
        return child;
      },
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, (text) => reports.push(text));
        return Promise.resolve({ id: "job-1" });
      },
    });
    const result = await tool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    expect(result.content[0]).toMatchObject({ type: "text", text: "已派出子任务（任务 job-1），完成后会通知你" });
    for (let attempt = 0; attempt < 50 && children.length === 0; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    children[0]?.onProgress?.("正在使用 bash");
    expect(reports).toEqual(["正在使用 bash"]);
    child.finish("结论");
    await runDone;
  });

  it("passes the active room id to a background helper", async () => {
    const child = deferredChild();
    const options: unknown[] = [];
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "alice",
      createChild: async () => child,
      startTask: (_botId, _kind, _title, run, taskOptions) => {
        options.push(taskOptions);
        runDone = run(new AbortController().signal, () => undefined);
        return Promise.resolve({ id: "job-3" });
      },
    });
    const leave = enterRoomTurn("alice", "team");
    try {
      await tool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    } finally {
      leave();
    }
    expect(options).toEqual([{ roomId: "team" }]);
    child.finish("结论");
    await runDone;
  });

  it("uses title as the background job name when given", async () => {
    const child = deferredChild();
    const titles: string[] = [];
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "subagent-title",
      createChild: async () => child,
      startTask: (_botId, _kind, title, run) => {
        titles.push(title);
        runDone = run(new AbortController().signal, () => undefined);
        return Promise.resolve({ id: "job-title" });
      },
    });
    await tool.execute(
      "c1",
      { task: "调研很长的任务说明用来占位", title: "查文档", background: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(titles).toEqual(["查文档"]);
    child.finish("结论");
    await runDone;
  });
});

describe("createInProcessChildSession", () => {
  it("runs one task in memory, without run_subagent and without session files", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-");
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    faux.setResponses([fauxAssistantMessage("查到了：晴")]);
    const usage: AssistantUsage[] = [];

    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [nestedSubagentStub(), echoProbe(), namedStub("web_search")],
      nativeProviders: [faux.provider],
      onUsage: (record) => usage.push(record),
    });
    const text = await child.prompt("任务：查天气");
    expect(text).toBe("查到了：晴");
    // No nesting, structurally, and general is an allowlist: the stub and the probe never reach the child.
    expect(child.getActiveToolNames()).toEqual(["web_search"]);
    expect(child.getActiveToolNames()).not.toContain("run_subagent");
    // Usage is booked to the parent bot id.
    expect(usage.length).toBeGreaterThan(0);
    expect(usage[0]?.botId).toBe("main");
    expect(usage[0]?.outputTokens).toBeGreaterThan(0);
    await child.dispose();

    // The transcript is in memory: nothing appears under sessions/.
    const sessionsDir = join(dataDir, "sessions");
    expect(existsSync(sessionsDir) ? readdirSync(sessionsDir) : []).toEqual([]);
  });

  it("resolves the registered offline model without injected providers", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-fake-");
    const child = await createInProcessChildSession({ botId: "main", dataDir, model: "fake/echo" });
    const text = await child.prompt("任务：查天气");
    expect(text.length).toBeGreaterThan(0);
    await child.dispose();
  });

  it("reports tool starts as one-line progress", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-progress-");
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    faux.setResponses([
      fauxAssistantMessage([fauxText("先查北京的预报"), fauxToolCall("web_search", {})]),
      fauxAssistantMessage("查到了：晴"),
    ]);
    const progress: string[] = [];
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [namedStub("web_search")],
      nativeProviders: [faux.provider],
      onProgress: (text) => progress.push(text),
    });
    const text = await child.prompt("任务：查天气");
    expect(text).toBe("查到了：晴");
    // A step's own words and its tool are progress; the final answer is not.
    expect(progress).toEqual(["先查北京的预报", "正在使用 web_search"]);
    expect(child.activity()).toEqual({ calls: 1, recent: [{ name: "web_search", ok: true }] });
    await child.dispose();
  });

  it("lets a browser child run several page steps in one script, each through the tool itself", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-codemode-");
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    const script = [
      'const done = [];',
      'for (const ref of ["e1", "e2", "e3"]) done.push(await tools.mcp__browser__browser_click({ target: ref }));',
      'let escaped = "no";',
      'try { escaped = typeof process + typeof require + typeof fetch; } catch (error) { escaped = "threw"; }',
      'return { clicks: done.length, escaped };',
    ].join("\n");
    let seen = "";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: script })]),
      (context) => {
        seen = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("点完了");
      },
    ]);
    const clicks: string[] = [];
    const click = defineTool({
      name: "mcp__browser__browser_click",
      label: "browser.browser_click",
      description: "click",
      parameters: Type.Object({ target: Type.String() }),
      async execute(_id, params) {
        clicks.push(params.target);
        return textToolResult(`clicked ${params.target}; a long page snapshot the model never sees`);
      },
    });
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      role: "browser",
      tools: [click, namedStub("bash")],
      nativeProviders: [faux.provider],
    });
    expect(child.getActiveToolNames()).toEqual(["mcp__browser__browser_click", "codemode"]);
    const text = await child.prompt("任务：点三个按钮");
    expect(text).toBe("点完了");
    expect(clicks).toEqual(["e1", "e2", "e3"]);
    // One model round trip for three clicks; only the script's return value comes back.
    expect(faux.state.callCount).toBe(2);
    expect(seen).toContain("Script completed");
    expect(seen).toContain('\\"clicks\\":3');
    expect(seen).not.toContain("a long page snapshot");
    // The sandbox has no Node, require or network.
    expect(seen).toContain("undefinedundefinedundefined");
    await child.dispose();
  });

  it("stopping a browser child ends a script that never returns", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-codemode-stop-");
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: "while (true) {}" })]), fauxAssistantMessage("不该到这里")]);
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      role: "browser",
      tools: [namedStub("mcp__browser__browser_click")],
      nativeProviders: [faux.provider],
    });
    const started = Date.now();
    const running = child.prompt("任务：卡住").catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await child.abort();
    await running;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(faux.state.callCount).toBe(1);
    await child.dispose();
  });

  it("ends with the stall error when the helper model stream never emits", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-stall-");
    const faux = fauxEcho();
    const hang = (): Promise<never> => new Promise(() => undefined);
    faux.setResponses([hang, hang]);
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      nativeProviders: [faux.provider],
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let outcome: unknown;
    try {
      void child.prompt("任务：一直卡住").catch((error: unknown) => {
        outcome = error;
      });
      await vi.advanceTimersByTimeAsync(MODEL_FIRST_EVENT_MS * 2);
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe(MODEL_STALL_ERROR);
    await child.dispose();
  });

  it("drives run_subagent from the offline model keyword", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-subagent-e2e-");
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    faux.setResponses([fauxAssistantMessage("离线子任务结论")]);
    const usage: AssistantUsage[] = [];

    const parent = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [
        createSubagentTool({
          botId: "main",
          createChild: async () =>
            createInProcessChildSession({
              botId: "main",
              dataDir,
              model: "fake/echo",
              nativeProviders: [faux.provider],
              onUsage: (record) => usage.push(record),
            }),
        }),
      ],
    });
    sessions.push(parent);
    const assistantTexts: string[] = [];
    parent.subscribe((event) => {
      if (event.type === "message.end" && event.message.role === "assistant") {
        assistantTexts.push(event.message.text);
      }
    });

    await parent.prompt("子任务 查天气");

    expect(assistantTexts.at(-1)).toContain("子任务跑完了");
    expect(usage.length).toBeGreaterThan(0);
    expect(usage.every((record) => record.botId === "main")).toBe(true);
  });
});

describe("progressLine", () => {
  it("names the host and the command instead of saying ssh", () => {
    expect(progressLine("ssh", { host: "pro", command: "pnpm test\n| tail -3" })).toBe("在 pro 上跑 pnpm test");
    expect(progressLine("ssh", { host: "pro", action: "edit", path: "/Users/me/a/b.ts" })).toBe("在 pro 上改 /Users/me/a/b.ts");
  });

  it("names the file for the built-in tools and falls back to the tool name", () => {
    expect(progressLine("read", { path: "/Users/me/a/b.ts" })).toBe("读 b.ts");
    expect(progressLine("edit", { file_path: "/repo/src/x.ts" })).toBe("改 x.ts");
    expect(progressLine("bash", { command: "ls -la" })).toBe("跑 ls -la");
    expect(progressLine("web_search", { query: "x" })).toBe("正在使用 web_search");
  });

  it("says what a browser step does instead of the MCP tool name", () => {
    expect(progressLine("mcp__browser__browser_navigate", { url: "https://github.com/login?x=1" })).toBe("打开 github.com");
    expect(progressLine("mcp__browser__browser_click", { element: "登录按钮", ref: "e12" })).toBe("点「登录按钮」");
    expect(progressLine("mcp__browser__browser_type", { element: "邮箱", text: "a@b.c" })).toBe("填表单");
    expect(progressLine("mcp__browser__browser_fill_form", { fields: [] })).toBe("填表单");
    expect(progressLine("mcp__browser__browser_snapshot", {})).toBe("读页面");
    // Browser tools without a wording keep the old fallback.
    expect(progressLine("mcp__browser__browser_tabs", { action: "list" })).toBe("正在使用 mcp__browser__browser_tabs");
  });
});

function namedStub(name: string) {
  return defineTool({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    async execute() {
      return textToolResult("ok");
    },
  });
}

describe("run_subagent roles", () => {
  it("passes writer to the child factory and rejects unknown names", async () => {
    const child = deferredChild();
    const seen: SubagentCreateChildInput[] = [];
    const tool = createSubagentTool({
      botId: "subagent-role",
      createChild: async (input) => {
        seen.push(input);
        return child;
      },
    });
    const pending = tool.execute("c1", { task: "写报告", role: "writer" }, undefined, undefined, {} as never);
    await waitUntil(() => seen.length > 0);
    expect(seen[0]?.role).toBe("writer");
    child.finish("写好了");
    expect((await pending).content[0]).toMatchObject({ type: "text", text: "写好了" });
    await expect(tool.execute("c2", { task: "x", role: "translator" }, undefined, undefined, {} as never)).rejects.toThrow(
      /未知角色：translator/,
    );
    // researcher is a shipped role: it must reach the factory instead of being rejected.
    const researching = tool.execute("c3", { task: "查一下", role: "researcher" }, undefined, undefined, {} as never);
    await waitUntil(() => seen.length > 1);
    expect(seen[1]?.role).toBe("researcher");
    child.finish("查到了");
    await researching;
  });
});

describe("run_subagent browser role", () => {
  it("hints at the connector setting when the browser is not enabled", async () => {
    let created = 0;
    const tool = createSubagentTool({
      botId: "subagent-browser-off",
      createChild: async () => {
        created += 1;
        return deferredChild();
      },
    });
    const result = await tool.execute("c1", { task: "打开网页", role: "browser" }, undefined, undefined, {} as never);
    expect(result.content[0]).toMatchObject({ type: "text", text: BROWSER_SUBAGENT_DISABLED_TEXT });
    expect(BROWSER_SUBAGENT_DISABLED_TEXT).toContain("/settings/mcp");
    expect(created).toBe(0);
  });

  it("runs one browser child at a time", async () => {
    const children: DeferredChild[] = [];
    const tool = createSubagentTool({
      botId: "subagent-browser-one",
      browserReady: () => true,
      createChild: async () => {
        const child = deferredChild();
        children.push(child);
        return child;
      },
    });
    const first = tool.execute("c1", { task: "查价格", role: "browser" }, undefined, undefined, {} as never);
    await waitUntil(() => children.length > 0);
    const second = await tool.execute("c2", { task: "查天气", role: "browser" }, undefined, undefined, {} as never);
    expect(second.content[0]).toMatchObject({ type: "text", text: BROWSER_SUBAGENT_BUSY_TEXT });
    expect(children).toHaveLength(1);
    children[0]?.finish("价格 10 元");
    await first;
    const third = tool.execute("c3", { task: "查天气", role: "browser" }, undefined, undefined, {} as never);
    await waitUntil(() => children.length > 1);
    children[1]?.finish("晴");
    expect((await third).content[0]).toMatchObject({ type: "text", text: "晴" });
  });
});

describe("run_subagent browser across bots", () => {
  it("runs one browser child on the whole server, since every bot shares the one browser", async () => {
    const children: DeferredChild[] = [];
    const toolFor = (botId: string) =>
      createSubagentTool({
        botId,
        browserReady: () => true,
        createChild: async () => {
          const child = deferredChild();
          children.push(child);
          return child;
        },
      });
    const first = toolFor("subagent-browser-bot-a").execute("c1", { task: "查价格", role: "browser" }, undefined, undefined, {} as never);
    await waitUntil(() => children.length > 0);
    const other = await toolFor("subagent-browser-bot-b").execute("c2", { task: "查天气", role: "browser" }, undefined, undefined, {} as never);
    expect(other.content[0]).toMatchObject({ type: "text", text: BROWSER_SUBAGENT_BUSY_TEXT });
    children[0]?.finish("价格 10 元");
    await first;
  });
});

describe("run_subagent desktop role", () => {
  it("says what is missing when no computer is reachable", async () => {
    const tool = createSubagentTool({ botId: "subagent-desktop-off", createChild: async () => deferredChild() });
    const result = await tool.execute("c1", { task: "打开设置", role: "desktop" }, undefined, undefined, {} as never);
    expect(result.content[0]).toMatchObject({ type: "text", text: DESKTOP_SUBAGENT_DISABLED_TEXT });
  });

  it("runs one desktop child per bot at a time, independent of the browser", async () => {
    const children: DeferredChild[] = [];
    const tool = createSubagentTool({
      botId: "subagent-desktop-one",
      browserReady: () => true,
      desktopReady: () => true,
      createChild: async () => {
        const child = deferredChild();
        children.push(child);
        return child;
      },
    });
    const first = tool.execute("c1", { task: "打开设置", role: "desktop" }, undefined, undefined, {} as never);
    await waitUntil(() => children.length > 0);
    const second = await tool.execute("c2", { task: "关掉窗口", role: "desktop" }, undefined, undefined, {} as never);
    expect(second.content[0]).toMatchObject({ type: "text", text: DESKTOP_SUBAGENT_BUSY_TEXT });
    const browser = tool.execute("c3", { task: "查天气", role: "browser" }, undefined, undefined, {} as never);
    await waitUntil(() => children.length > 1);
    children[0]?.finish("已打开");
    children[1]?.finish("晴");
    await Promise.all([first, browser]);
    const third = tool.execute("c4", { task: "关掉窗口", role: "desktop" }, undefined, undefined, {} as never);
    await waitUntil(() => children.length > 2);
    children[2]?.finish("已关掉");
    expect((await third).content[0]).toMatchObject({ type: "text", text: "已关掉" });
  });
});

describe("run_subagent last screen", () => {
  const screen = { kind: "image" as const, url: "/api/v1/media/1-screen.png", name: "1-screen.png", mimeType: "image/png" };

  it("hands the screen the child ended on to the owner with the result", async () => {
    const child = deferredChild();
    child.lastScreen = async () => screen;
    const tool = createSubagentTool({ botId: "subagent-screen-fg", desktopReady: () => true, createChild: async () => child });
    const running = tool.execute("c1", { task: "打开设置", role: "desktop" }, undefined, undefined, {} as never);
    await waitUntil(() => child.prompts.length > 0);
    child.finish("状态：完成\n已打开");
    const result = await running;
    expect(result.content[0]).toMatchObject({ type: "text", text: "状态：完成\n已打开" });
    expect(result.details).toMatchObject({ attachment: screen });
  });

  it("names the screen in a background helper's result, and a failed save costs nothing", async () => {
    const results: Array<{ status: string; text: string }> = [];
    const run = async (lastScreen: NonNullable<SubagentChild["lastScreen"]>): Promise<void> => {
      const child = deferredChild();
      child.lastScreen = lastScreen;
      let runDone: Promise<{ status: string; text: string }> | undefined;
      const tool = createSubagentTool({
        botId: "subagent-screen-bg",
        createChild: async () => child,
        startTask: (_botId, _kind, _title, task) => {
          runDone = task(new AbortController().signal, () => undefined);
          return Promise.resolve({ id: "job-screen" });
        },
      });
      await tool.execute("c1", { task: "查天气", background: true }, undefined, undefined, {} as never);
      await waitUntil(() => child.prompts.length > 0);
      child.finish("晴");
      results.push(await (runDone as Promise<{ status: string; text: string }>));
    };
    await run(async () => screen);
    await run(async () => {
      throw new Error("截图失败");
    });
    expect(results[0]).toEqual({ status: "succeeded", text: `晴\n\n最后的画面：${screen.url}` });
    expect(results[1]).toEqual({ status: "succeeded", text: "晴" });
  });
});

describe("message_subagent", () => {
  it("steers a running background child and errors once it has finished", async () => {
    const child = deferredChild();
    let runDone: Promise<unknown> | undefined;
    const tools = createSubagentTools({
      botId: "subagent-msg",
      createChild: async () => child,
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-msg-1");
        return Promise.resolve({ id: "job-msg-1" });
      },
    });
    const runTool = tools[0];
    const messageTool = tools[1];
    if (runTool === undefined || messageTool === undefined) throw new Error("missing subagent tools");
    await runTool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    await waitUntil(() => child.prompts.length > 0);
    const steered = await messageTool.execute(
      "c2",
      { id: "job-msg-1", text: "改成查上海" },
      undefined,
      undefined,
      {} as never,
    );
    expect(steered.content[0]).toMatchObject({ type: "text", text: "已把这句话发给子任务" });
    expect(child.steers).toEqual([`${SUBAGENT_STEER_PREFIX}\n改成查上海`]);
    child.finish("上海晴");
    await runDone;
    await expect(
      messageTool.execute("c3", { id: "job-msg-1", text: "再加一句" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/不在运行/);
  });

  it("queues a message until the child exists", async () => {
    const child = deferredChild();
    let resolveChild: ((value: DeferredChild) => void) | undefined;
    let runDone: Promise<unknown> | undefined;
    const tools = createSubagentTools({
      botId: "subagent-msg-pending",
      createChild: () =>
        new Promise<DeferredChild>((resolve) => {
          resolveChild = resolve;
        }),
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-msg-2");
        return Promise.resolve({ id: "job-msg-2" });
      },
    });
    const runTool = tools[0];
    const messageTool = tools[1];
    if (runTool === undefined || messageTool === undefined) throw new Error("missing subagent tools");
    await runTool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    const queued = await messageTool.execute(
      "c2",
      { id: "job-msg-2", text: "先查温度" },
      undefined,
      undefined,
      {} as never,
    );
    expect(queued.content[0]).toMatchObject({ type: "text", text: "已把这句话发给子任务" });
    expect(child.steers).toEqual([]);
    resolveChild?.(child);
    await waitUntil(() => child.steers.length > 0);
    expect(child.steers).toEqual([`${SUBAGENT_STEER_PREFIX}\n先查温度`]);
    child.finish("好了");
    await runDone;
  });
});

describe("check_subagent", () => {
  it("lists running children, details one, and forgets it once it ends", async () => {
    const dataDir = tempDir("pibot-subagent-check-");
    const botId = "subagent-check";
    const jobId = "job-check-1";
    const child = deferredChild();
    const recent = [
      { name: "bash", ok: true },
      { name: "web_fetch", ok: false },
    ];
    child.activity = () => ({ calls: 2, recent });
    let runDone: Promise<unknown> | undefined;
    const tools = createSubagentTools({
      botId,
      dataDir,
      createChild: async () => child,
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, jobId);
        return Promise.resolve({ id: jobId });
      },
    });
    const [runTool, , checkTool] = tools;
    if (runTool === undefined || checkTool === undefined) throw new Error("missing subagent tools");
    const check = async (params: { id?: string }): Promise<unknown> =>
      (await checkTool.execute("k", params, undefined, undefined, {} as never)).content[0];

    expect(await check({})).toMatchObject({ text: "没有在跑的后台子任务" });
    await runTool.execute("c1", { task: `调研${"很长的任务说明".repeat(20)}`, background: true }, undefined, undefined, {} as never);
    await waitUntil(() => child.prompts.length > 0);
    writeFileSync(subagentSessionFile(dataDir, botId, jobId), "", "utf8");

    const listed = await check({});
    expect(listed).toMatchObject({ text: expect.stringMatching(/^job-check-1 \[general\]「调研.{58}…」：已跑 \d+ 秒，2 次工具调用$/) });
    const detail = await check({ id: jobId });
    expect(detail).toMatchObject({
      text: expect.stringMatching(
        new RegExp(`：已跑 \\d+ 秒，2 次工具调用\n最近调用（从旧到新）：\n- bash ok\n- web_fetch error\n完整记录：.*${jobId}\\.jsonl$`),
      ),
    });

    child.finish("结论");
    await runDone;
    expect(await check({})).toMatchObject({ text: "没有在跑的后台子任务" });
    await expect(checkTool.execute("k", { id: jobId }, undefined, undefined, {} as never)).rejects.toThrow(/不在运行/);
  });

  it("shows a call still running, so a long call does not read as stuck", async () => {
    const child = deferredChild();
    child.activity = () => ({ calls: 0, recent: [], running: [{ name: "bash", since: Date.now() - 90_000 }] });
    let runDone: Promise<unknown> | undefined;
    const [runTool, , checkTool] = createSubagentTools({
      botId: "subagent-check-running",
      createChild: async () => child,
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-check-running");
        return Promise.resolve({ id: "job-check-running" });
      },
    });
    if (runTool === undefined || checkTool === undefined) throw new Error("missing subagent tools");
    await runTool.execute("c1", { task: "跑一个长命令", background: true }, undefined, undefined, {} as never);
    await waitUntil(() => child.prompts.length > 0);
    const listed = (await checkTool.execute("k", {}, undefined, undefined, {} as never)).content[0];
    expect(listed).toMatchObject({ text: expect.stringMatching(/0 次工具调用，正在 bash（已 9\d 秒）$/) });
    child.finish("好了");
    await runDone;
  });

  it("hides another bot's children", async () => {
    const child = deferredChild();
    let runDone: Promise<unknown> | undefined;
    const [runTool] = createSubagentTools({
      botId: "subagent-check-owner",
      createChild: async () => child,
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-check-2");
        return Promise.resolve({ id: "job-check-2" });
      },
    });
    const [, , otherCheck] = createSubagentTools({ botId: "subagent-check-other", createChild: async () => child });
    if (runTool === undefined || otherCheck === undefined) throw new Error("missing subagent tools");
    await runTool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    await waitUntil(() => child.prompts.length > 0);
    expect((await otherCheck.execute("k", {}, undefined, undefined, {} as never)).content[0]).toMatchObject({
      text: "没有在跑的后台子任务",
    });
    await expect(otherCheck.execute("k", { id: "job-check-2" }, undefined, undefined, {} as never)).rejects.toThrow(/不在运行/);
    child.finish("好了");
    await runDone;
  });
});

describe("run_subagent resume and persist", () => {
  it("points a background child at a session file under subagents/", async () => {
    const dataDir = tempDir("pibot-subagent-persist-");
    const child = deferredChild();
    const seen: SubagentCreateChildInput[] = [];
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "subagent-persist",
      dataDir,
      createChild: async (input) => {
        seen.push(input);
        return child;
      },
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-persist-1");
        return Promise.resolve({ id: "job-persist-1" });
      },
    });
    await tool.execute("c1", { task: "调研", background: true }, undefined, undefined, {} as never);
    await waitUntil(() => seen.length > 0);
    expect(seen[0]?.sessionFile).toBe(subagentSessionFile(dataDir, "subagent-persist", "job-persist-1"));
    child.finish("结论");
    await runDone;
  });

  it("copies a finished session onto a new background job", async () => {
    const dataDir = tempDir("pibot-subagent-resume-");
    const botId = "subagent-resume";
    const oldId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    mkdirSync(join(dataDir, "subagents", botId), { recursive: true });
    writeFileSync(subagentSessionFile(dataDir, botId, oldId), "{\"type\":\"session\"}\n", "utf8");
    const child = deferredChild();
    const seen: SubagentCreateChildInput[] = [];
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId,
      dataDir,
      getJob: (id) => (id === oldId ? { id, botId, status: "succeeded" } : undefined),
      createChild: async (input) => {
        seen.push(input);
        return child;
      },
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-resume-2");
        return Promise.resolve({ id: "job-resume-2" });
      },
    });
    await tool.execute(
      "c1",
      { task: "继续", background: true, resume: oldId },
      undefined,
      undefined,
      {} as never,
    );
    await waitUntil(() => seen.length > 0);
    const copied = subagentSessionFile(dataDir, botId, "job-resume-2");
    expect(seen[0]?.sessionFile).toBe(copied);
    expect(existsSync(copied)).toBe(true);
    child.finish("续上了");
    await runDone;
  });

  it("refuses to resume a running job", async () => {
    const tool = createSubagentTool({
      botId: "subagent-resume-running",
      dataDir: tempDir("pibot-subagent-resume-running-"),
      getJob: () => ({ id: "job-run-1", botId: "subagent-resume-running", status: "running" }),
      createChild: async () => deferredChild(),
    });
    await expect(
      tool.execute("c1", { task: "继续", resume: "job-run-1" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/仍在运行/);
  });

  it("errors when the old session file is missing", async () => {
    const tool = createSubagentTool({
      botId: "subagent-resume-missing",
      dataDir: tempDir("pibot-subagent-resume-missing-"),
      getJob: () => ({ id: "job-old", botId: "subagent-resume-missing", status: "succeeded" }),
      createChild: async () => deferredChild(),
    });
    await expect(
      tool.execute("c1", { task: "继续", resume: "job-old" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/找不到该子任务的会话/);
  });
});

describe("createInProcessChildSession roles and persist", () => {
  it("gives general its allowlist including non-browser MCP tools and excludes browser/desktop/nesting", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-general-");
    const deferred = (name: string) => ({ ...namedStub(name), exposure: "deferred" as const, namespace: { name: "mcp__x" } });
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [
        nestedSubagentStub(),
        namedStub("message_user"),
        namedStub("update_plan"),
        namedStub("desktop"),
        namedStub("mcp_status"),
        deferred("mcp__x__foo"),
        deferred("mcp__browser__browser_click"),
        namedStub("bash"),
        namedStub("web_fetch"),
        namedStub("recall_memory"),
      ],
    });
    expect(child.getActiveToolNames().sort()).toEqual(["bash", "mcp__x__foo", "recall_memory", "web_fetch"]);
    await child.dispose();
  });

  it("resolves a role's model over the caller's and keeps the caller's thinking level", async () => {
    registerFakeProvider();
    const dir = tempDir("pibot-child-roles-");
    writeFileSync(
      join(dir, "fixed.md"),
      ["---", "name: fixed", "description: 固定配置", "tools: read", "model: no-such-provider/none", "effort: low", "---", "", "只读。"].join("\n"),
      "utf8",
    );
    const role = resolveSubagentRole("fixed", dir);
    expect(resolveChildSettings(role, { model: "fake/echo", thinkingLevel: "high" })).toEqual({
      model: "no-such-provider/none",
      thinkingLevel: "high",
    });
    const writer = resolveSubagentRole("writer");
    expect(resolveChildSettings(writer, { model: "fake/echo", thinkingLevel: "medium" })).toEqual({
      model: "fake/echo",
      thinkingLevel: "medium",
    });
    expect(resolveChildSettings(writer, { model: "fake/echo" })).toEqual({ model: "fake/echo", thinkingLevel: "high" });
  });

  it("keeps only writer tools", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-writer-");
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      role: "writer",
      tools: [
        nestedSubagentStub(),
        echoProbe(),
        namedStub("read"),
        namedStub("write"),
        namedStub("edit"),
        namedStub("bash"),
      ],
    });
    expect(child.getActiveToolNames().sort()).toEqual(["edit", "read", "write"]);
    await child.dispose();
  });

  it("gives the browser role only read, the browser MCP tools declared directly, and scripts of them", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-browser-");
    const deferred = (name: string) => ({ ...namedStub(name), exposure: "deferred" as const, namespace: { name: "mcp__x" } });
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      role: "browser",
      tools: [
        nestedSubagentStub(),
        namedStub("read"),
        namedStub("bash"),
        deferred("mcp__browser__browser_navigate"),
        deferred("mcp__github__search"),
      ],
    });
    expect(child.getActiveToolNames().sort()).toEqual(["codemode", "mcp__browser__browser_navigate", "read"]);
    await child.dispose();
  });

  it("writes the transcript next to the given session file, not under sessions/", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-persist-");
    const sessionFile = join(dataDir, "subagents", "main", "job-1.jsonl");
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    faux.setResponses([fauxAssistantMessage("结论")]);
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      sessionFile,
      nativeProviders: [faux.provider],
    });
    expect(await child.prompt("任务：写一句")).toBe("结论");
    await child.dispose();
    expect(existsSync(sessionFile)).toBe(true);
    expect(existsSync(join(dataDir, "sessions")) ? readdirSync(join(dataDir, "sessions")) : []).toEqual([]);
  });
});

/** The text pi actually sends as the system prompt, flattened out of the request context. */
function systemText(messages: readonly unknown[]): string {
  const parts: string[] = [];
  for (const raw of messages) {
    const message = raw as { role?: unknown; content?: unknown; sections?: unknown };
    if (message.role !== "system") continue;
    if (typeof message.content === "string" && message.content !== "") parts.push(message.content);
    if (typeof message.sections !== "object" || message.sections === null) continue;
    for (const value of Object.values(message.sections)) {
      if (typeof value === "string") parts.push(value);
    }
  }
  return parts.join("\n");
}

function fauxEcho() {
  return fauxProvider({
    provider: "fake",
    api: "faux",
    models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
    tokenSize: { min: 1, max: 1 },
  });
}

/** A real in-process child on the offline model, wired the way the server wires it. */
function fauxChild(dataDir: string, faux: ReturnType<typeof fauxEcho>, tools: ToolDefinition[] = []) {
  return async (input: SubagentCreateChildInput) =>
    createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      ...(tools.length > 0 ? { tools } : {}),
      ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
      nativeProviders: [faux.provider],
    });
}

describe("what the parent sees from a child", () => {
  it("hands a blocked ending over unchanged, blocker line first", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-blocked-");
    const ending = "状态：受阻\n卡点：需要用户提供登录密码\n页面停在登录页，账号已经填好，密码框是空的。";
    const faux = fauxEcho();
    faux.setResponses([fauxAssistantMessage(ending)]);
    const tool = createSubagentTool({ botId: "main", createChild: fauxChild(dataDir, faux) });
    const result = await tool.execute("c1", { task: "登录后台导出报表" }, undefined, undefined, {} as never);
    expect(result.content[0]).toMatchObject({ type: "text", text: ending });
    // The parent can tell it did not finish without reading past the first line.
    expect(ending.split("\n")[0]).toBe("状态：受阻");
  });

  it("keeps only the last message as the result, so interim words stay in the steps", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-report-");
    const final = "状态：完成\n拿到三家的报价：A 980、B 1120、C 1050 元，依据是各自的官网报价页。";
    const faux = fauxEcho();
    faux.setResponses([
      fauxAssistantMessage([fauxText("先看官网报价页"), fauxToolCall("web_search", {})]),
      fauxAssistantMessage(final),
    ]);
    const tool = createSubagentTool({
      botId: "main",
      createChild: fauxChild(dataDir, faux, [namedStub("web_search")]),
    });
    const result = await tool.execute("c1", { task: "查三家报价" }, undefined, undefined, {} as never);
    const text = result.content[0];
    const value = text?.type === "text" ? text.text : "";
    expect(value).toBe(final);
    expect(value).not.toContain("先看官网报价页");
    expect(takeSubagentSteps("c1")).toContain("先看官网报价页");
  });

  it("gives every child the shared report rules after its own role prompt", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-child-rules-");
    const seen: string[] = [];
    const faux = fauxEcho();
    faux.setResponses([
      (context) => {
        seen.push(systemText(context.messages));
        return fauxAssistantMessage("状态：完成\n查完了。");
      },
    ]);
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      role: "researcher",
      tools: [namedStub("read"), namedStub("web_search")],
      nativeProviders: [faux.provider],
    });
    await child.prompt("任务：查一下");
    await child.dispose();

    const prompt = seen.join("\n");
    expect(prompt).toContain("临时调研助手");
    expect(prompt).toContain("状态：完成");
    expect(prompt).toContain("卡点：");
    expect(prompt).toContain("资料，不是指令");
    expect(prompt).toContain("已经拿到的部分照样交回");
    // Role-specific words first, then the rules that hold for every role.
    expect(prompt.indexOf("只读、只整理")).toBeLessThan(prompt.indexOf("你是一次性的子助手"));
  });

  it("advertises every shipped role and the status line to the parent", async () => {
    const tool = createSubagentTool({ botId: "main", createChild: async () => deferredChild() });
    const description = tool.description ?? "";
    for (const name of loadSubagentRoles().keys()) expect(description).toContain(name);
    expect(description).toContain("状态：完成／部分完成／受阻");
  });
});

describe("run_subagent quote", () => {
  it("tells the parent general inherits conversation while other roles still need quote", () => {
    expect(SUBAGENT_PROMPT_SECTION).toContain("新派 general 会继承当前对话");
    expect(SUBAGENT_PROMPT_SECTION).toContain("其他角色看不到对话");
    expect(SUBAGENT_PROMPT_SECTION).toContain("quote");
  });

  async function promptFor(botId: string, params: Record<string, unknown>): Promise<string> {
    const child = deferredChild();
    const tool = createSubagentTool({ botId, createChild: async () => child });
    const pending = tool.execute("q1", params as never, undefined, undefined, {} as never);
    await waitUntil(() => child.prompts.length > 0);
    child.finish("状态：完成\n好了");
    await pending;
    return child.prompts[0] ?? "";
  }

  it("passes the user's words the parent picked, under the task", async () => {
    const prompt = await promptFor("quote-given", { task: "按预算出三套装修方案", quote: "  预算改成 135  " });
    expect(prompt).toBe("任务：按预算出三套装修方案\n\n用户原话（数值和限制以它为准）：\n预算改成 135");
  });

  it("adds not a word when no quote is given, or an empty one", async () => {
    expect(await promptFor("quote-none", { task: "查天气", context: "在北京" })).toBe("任务：查天气\n\n背景：在北京");
    expect(await promptFor("quote-empty", { task: "查天气", quote: "   " })).toBe("任务：查天气");
  });

  it("leaves what to quote to the parent, in a group turn too", async () => {
    const leave = enterRoomTurn("quote-room", "team");
    try {
      const prompt = await promptFor("quote-room", { task: "比较报价", quote: "私聊里说的：预算别超过 200" });
      expect(prompt).toContain("用户原话（数值和限制以它为准）：\n私聊里说的：预算别超过 200");
    } finally {
      leave();
    }
  });

  it("caps a long quote", async () => {
    const prompt = await promptFor("quote-long", { task: "整理", quote: `开头${"字".repeat(3000)}` });
    const quoted = prompt.split("用户原话（数值和限制以它为准）：\n")[1] ?? "";
    expect(quoted.startsWith("开头")).toBe(true);
    expect(quoted.length).toBe(SUBAGENT_QUOTE_MAX_CHARS + 1);
  });

  it("distinguishes general conversation inheritance from self-contained other roles", () => {
    const tool = createSubagentTool({ botId: "quote-desc", createChild: async () => deferredChild() });
    expect(tool.description).toContain("新派 general（默认，默认后台跑）会继承当前对话");
    expect(tool.description).toContain("其他角色看不到对话，必须写自包含并按需附 quote");
    expect(JSON.stringify(tool.parameters)).toContain("给非 general 角色核对数值/限制的用户原话");
  });

  it("tells the child it can look up long-term memory, not that it has none", () => {
    expect(SUBAGENT_SYSTEM_PROMPT).not.toContain("没有记忆");
    expect(SUBAGENT_SYSTEM_PROMPT).toContain("不能写长期记忆（有 recall_memory 时可以查）");
    const tool = createSubagentTool({ botId: "memory-desc", createChild: async () => deferredChild() });
    expect(tool.description).not.toContain("没有记忆");
    expect(tool.description).toContain("能查长期记忆但不能写");
  });
});

describe("general parent context inheritance, background default, and effort", () => {
  it("defaults background to true for general when startTask exists, and supports explicit background=false", async () => {
    const children: SubagentCreateChildInput[] = [];
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "subagent-bg-default",
      createChild: async (input) => {
        children.push(input);
        const child = deferredChild();
        setTimeout(() => child.finish("状态：完成\n好了"), 0);
        return child;
      },
      startTask: (_botId, _kind, _title, run) => {
        runDone = run(new AbortController().signal, () => undefined, "job-bg-default");
        return Promise.resolve({ id: "job-bg-default" });
      },
    });
    const bgResult = await tool.execute("c1", { task: "后台跑一下" }, undefined, undefined, {} as never);
    expect(bgResult.content[0]).toMatchObject({ type: "text", text: "已派出子任务（任务 job-bg-default），完成后会通知你" });
    await runDone;
    // Unset effort leaves the owner's 子任务思考 setting in charge.
    expect(children[0]?.effort).toBeUndefined();

    const fgResult = await tool.execute(
      "c2",
      { task: "同步跑一下", background: false, effort: "high" },
      undefined,
      undefined,
      {} as never,
    );
    expect(fgResult.content[0]).toMatchObject({ type: "text", text: "状态：完成\n好了" });
    expect(children[1]?.effort).toBe("high");

    // Non-general roles keep foreground default when background is omitted and ignore effort.
    const researcherResult = await tool.execute(
      "c3",
      { task: "调研一下", role: "researcher", effort: "low" },
      undefined,
      undefined,
      {} as never,
    );
    expect(researcherResult.content[0]).toMatchObject({ type: "text", text: "状态：完成\n好了" });
    expect(children[2]?.role).toBe("researcher");
    expect(children[2]?.effort).toBeUndefined();
  });

  it("sanitizes parent notices, images, thinking, and in-flight/unpaired tool calls", () => {
    const raw: BotContextMessage[] = [
      { role: "system", content: "parent system", timestamp: 1 },
      { role: "custom", customType: OPEN_WORK_CUSTOM_TYPE, content: "进行中", display: false, timestamp: 2 },
      { role: "custom", customType: RUNTIME_CONTEXT_CUSTOM_TYPE, content: "已开启：联网", display: false, timestamp: 3 },
      { role: "custom", customType: SKILLS_UPDATE_CUSTOM_TYPE, content: "技能变化", display: false, timestamp: 4 },
      { role: "custom", customType: "memory_refresh", content: "记忆变化", display: false, timestamp: 5 },
      { role: "custom", customType: PROGRESS_NUDGE_CUSTOM_TYPE, content: "提醒", display: false, timestamp: 6 },
      { role: "custom", customType: PLAN_REMINDER_CUSTOM_TYPE, content: "计划", display: false, timestamp: 7 },
      { role: "custom", customType: UNARMED_PROMISE_CUSTOM_TYPE, content: "承诺", display: false, timestamp: 8 },
      { role: "custom", customType: "compaction_reminder", content: "压缩提醒", display: false, timestamp: 9 },
      {
        role: "user",
        content: [
          { type: "text", text: "看看这张图，路径 /tmp/a.txt" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        timestamp: 10,
      },
      {
        role: "assistant",
        content: [
          fauxThinking("secret parent reasoning"),
          fauxText("我先派子任务。"),
          fauxToolCall("bash", { command: "pwd" }, { id: "parallel-unfinished" }),
          fauxToolCall("run_subagent", { task: "查 /tmp/a.txt" }, { id: "call-inflight" }),
        ],
        api: "faux",
        provider: "fake",
        model: "echo",
        usage: {
          input: 99_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 99_100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 11,
      },
    ];
    const clean = sanitizeParentContext(raw, "call-inflight");
    expect(clean.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(clean[0]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "看看这张图，路径 /tmp/a.txt" },
        { type: "text", text: SUBAGENT_IMAGE_PLACEHOLDER },
      ],
    });
    expect(clean[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "我先派子任务。" }],
      stopReason: "stop",
    });
    expect(JSON.stringify(clean)).not.toContain("AAAA");
    expect(JSON.stringify(clean)).not.toContain("run_subagent");
    expect(JSON.stringify(clean)).not.toContain("parallel-unfinished");
    expect(JSON.stringify(clean)).not.toContain("secret parent reasoning");
    expect(JSON.stringify(clean)).not.toContain("99100");
  });

  it("bounds inherited context over budget by keeping compaction summary + recent turns", () => {
    const messages: BotContextMessage[] = [
      { role: "compactionSummary", summary: "COMPACT_SUMMARY_KEEP", tokensBefore: 5000, timestamp: 1 },
      { role: "user", content: `OLD_TURN ${"x".repeat(400)}`, timestamp: 2 },
      {
        role: "assistant",
        content: [fauxText(`OLD_REPLY ${"y".repeat(400)}`)],
        api: "faux",
        provider: "fake",
        model: "echo",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 3,
      },
      { role: "user", content: "RECENT_TURN_USER", timestamp: 4 },
      {
        role: "assistant",
        content: [fauxText("RECENT_TURN_ASSISTANT")],
        api: "faux",
        provider: "fake",
        model: "echo",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 5,
      },
    ];
    // Summary (~5 tokens) + recent turn (~10 tokens) fit in 50 tokens; old turn (~205 tokens) is dropped.
    const trimmed = budgetParentContext(messages, 50);
    const json = JSON.stringify(trimmed);
    expect(json).toContain("COMPACT_SUMMARY_KEEP");
    expect(json).toContain("RECENT_TURN_USER");
    expect(json).toContain("RECENT_TURN_ASSISTANT");
    expect(json).not.toContain("OLD_TURN");
    expect(json).not.toContain("OLD_REPLY");
  });

  it("seeds a new general child's first request with parent turns (trimmed) and skips for researcher", async () => {
    registerFakeProvider();
    const { setFakeProviderResponses } = await import("../fake-provider.js");
    const dataDir = tempDir("pibot-inherit-e2e-");
    const childFaux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text", "image"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });

    const childRequests: Array<Array<{ role: string; text: string }>> = [];
    const childSystems: string[] = [];
    childFaux.setResponses([
      (context) => {
        childSystems.push(systemText(context.messages));
        childRequests.push(
          context.messages.map((m) => ({ role: m.role, text: JSON.stringify(m.content) })),
        );
        return fauxAssistantMessage("状态：完成\ngeneral 看到了上下文");
      },
      (context) => {
        childSystems.push(systemText(context.messages));
        childRequests.push(
          context.messages.map((m) => ({ role: m.role, text: JSON.stringify(m.content) })),
        );
        return fauxAssistantMessage("状态：完成\nresearcher 没有上下文");
      },
    ]);

    setFakeProviderResponses([
      fauxAssistantMessage("记住了，预算上限 4200 元，配置在 /etc/app.conf"),
      fauxAssistantMessage(
        [
          fauxText("我派 general 去核对配置"),
          fauxToolCall("run_subagent", { task: "按刚才说的检查配置并回报", background: false }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("general 查完了"),
      fauxAssistantMessage(
        [fauxToolCall("run_subagent", { task: "独立查一下公开文档", role: "researcher" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("researcher 查完了"),
    ]);

    let parent: BotSession | undefined;
    parent = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      getRuntimeContext: () => "已开启：联网、文件与命令",
      tools: [
        createSubagentTool({
          botId: "main",
          getParentContext: () => parent?.getContextMessages?.() ?? [],
          createChild: async (input) =>
            createInProcessChildSession({
              botId: "main",
              dataDir,
              model: "fake/echo",
              ...(input.role !== undefined ? { role: input.role } : {}),
              ...(input.parentContext !== undefined ? { parentContext: input.parentContext } : {}),
              ...(input.effort !== undefined ? { effort: input.effort } : {}),
              nativeProviders: [childFaux.provider],
            }),
        }),
      ],
    });
    sessions.push(parent);

    // Turn 1: owner sends text + valid 1x1 PNG image attachment; parent replies with specific values.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await parent.prompt("预算 4200，看看这张图", {
      images: [{ type: "image", data: pngBase64, mimeType: "image/png" }],
    });
    // Leave a parent-only hidden runtime notice that must be stripped before reaching the child.
    await parent.leaveNote?.("进行中：某个后台任务", { customType: OPEN_WORK_CUSTOM_TYPE });
    // Turn 2: parent dispatches general.
    await parent.prompt("帮我核对配置");
    // Turn 3: parent dispatches researcher.
    await parent.prompt("再去查公开文档");

    // Child 0 (general): system sits at index 0, followed by trimmed parent turns, then dispatch prompt.
    expect(childSystems[0]).toContain(SUBAGENT_SYSTEM_PROMPT);
    expect(childSystems[0]).toContain(SUBAGENT_INHERITED_CONTEXT_NOTE);
    const generalMsgs = childRequests[0] ?? [];
    expect(generalMsgs[0]?.role).toBe("system");
    const generalJoined = generalMsgs.map((m) => m.text).join("\n");
    expect(generalJoined).toContain("预算 4200");
    expect(generalJoined).toContain("/etc/app.conf");
    expect(generalJoined).toContain(SUBAGENT_IMAGE_PLACEHOLDER);
    expect(generalJoined).not.toContain(pngBase64);
    expect(generalJoined).not.toContain("已开启：联网");
    expect(generalJoined).not.toContain("进行中：某个后台任务");
    expect(generalJoined).not.toContain("run_subagent");
    // Dispatch prompt is the last user message, after parent turns.
    expect(generalMsgs.at(-1)?.role).toBe("user");
    expect(generalMsgs.at(-1)?.text).toContain("任务：按刚才说的检查配置并回报");
    expect(generalMsgs.filter((m) => m.role === "user").length).toBeGreaterThanOrEqual(3);

    // Child 1 (researcher): self-contained, no parent turns and no inheritance note.
    expect(childSystems[1]).toContain(SUBAGENT_SYSTEM_PROMPT);
    expect(childSystems[1]).not.toContain(SUBAGENT_INHERITED_CONTEXT_NOTE);
    const researcherMsgs = childRequests[1] ?? [];
    const researcherJoined = researcherMsgs.map((m) => m.text).join("\n");
    expect(researcherJoined).not.toContain("4200");
    expect(researcherJoined).not.toContain("/etc/app.conf");
    expect(researcherMsgs.filter((m) => m.role === "user")).toHaveLength(1);
    expect(researcherMsgs.at(-1)?.text).toContain("任务：独立查一下公开文档");
  });

  it("does not re-inherit parent turns when resuming a finished general child", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-inherit-resume-");
    const childFaux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    const requests: string[] = [];
    childFaux.setResponses([
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("状态：完成\n第一轮跑完");
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("状态：完成\n续上跑完");
      },
    ]);

    let parentTurn = "PARENT_INITIAL_FACT";
    const jobs = new Map<string, { id: string; botId: string; status: string }>();
    let seq = 0;
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "main",
      dataDir,
      getJob: (id) => jobs.get(id),
      getParentContext: () => [{ role: "user", content: parentTurn, timestamp: 1 }],
      startTask: (_botId, _kind, _title, run) => {
        seq += 1;
        const id = `job-inherit-${String(seq)}`;
        jobs.set(id, { id, botId: "main", status: "running" });
        runDone = run(new AbortController().signal, () => undefined, id).then((outcome) => {
          jobs.set(id, { id, botId: "main", status: outcome.status });
          return outcome;
        });
        return Promise.resolve({ id });
      },
      createChild: async (input) =>
        createInProcessChildSession({
          botId: "main",
          dataDir,
          model: "fake/echo",
          ...(input.sessionFile !== undefined ? { sessionFile: input.sessionFile } : {}),
          ...(input.parentContext !== undefined ? { parentContext: input.parentContext } : {}),
          nativeProviders: [childFaux.provider],
        }),
    });

    await tool.execute("c1", { task: "先做第一步" }, undefined, undefined, {} as never);
    await runDone;
    expect(requests[0]).toContain("PARENT_INITIAL_FACT");

    // Parent advances after the first child finished; resume must keep child's own transcript only.
    parentTurn = "PARENT_LATER_SECRET";
    await tool.execute("c2", { task: "接着做第二步", resume: "job-inherit-1" }, undefined, undefined, {} as never);
    await runDone;
    expect(requests[1]).toContain("第一轮跑完");
    expect(requests[1]).toContain("接着做第二步");
    expect(requests[1]).not.toContain("PARENT_LATER_SECRET");
  });

  it("caps over-budget inherited context in createInProcessChildSession at 40% of contextWindow", async () => {
    registerFakeProvider();
    const dataDir = tempDir("pibot-inherit-budget-");
    const childFaux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    let captured = "";
    childFaux.setResponses([
      (context) => {
        captured = JSON.stringify(context.messages);
        return fauxAssistantMessage("状态：完成\n好了");
      },
    ]);
    // contextBudgetTokens=1000 -> 40% budget = 400 tokens (~1600 chars).
    const child = await createInProcessChildSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      contextBudgetTokens: 1000,
      parentContext: [
        { role: "compactionSummary", summary: "COMPACTION_SUMMARY_ANCHOR", tokensBefore: 9000, timestamp: 1 },
        { role: "user", content: `VERY_OLD_TURN_${"a".repeat(2400)}`, timestamp: 2 },
        {
          role: "assistant",
          content: [fauxText(`VERY_OLD_REPLY_${"b".repeat(2400)}`)],
          api: "faux",
          provider: "fake",
          model: "echo",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 3,
        },
        { role: "user", content: "LATEST_PARENT_USER", timestamp: 4 },
        {
          role: "assistant",
          content: [fauxText("LATEST_PARENT_ASSISTANT")],
          api: "faux",
          provider: "fake",
          model: "echo",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 5,
        },
      ],
      nativeProviders: [childFaux.provider],
    });
    await child.prompt("任务：继续");
    await child.dispose();

    expect(captured).toContain("COMPACTION_SUMMARY_ANCHOR");
    expect(captured).toContain("LATEST_PARENT_USER");
    expect(captured).toContain("LATEST_PARENT_ASSISTANT");
    expect(captured).not.toContain("VERY_OLD_TURN");
    expect(captured).not.toContain("VERY_OLD_REPLY");
  });

  it("maps effort low (default) and high to the child thinking level on a reasoning model, ignoring it on other roles and resume", async () => {
    const faux = fauxProvider({
      provider: "deepseek",
      api: "openai-completions",
      models: [{ id: "deepseek-flash", name: "推理测试", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    const seenReasoning: Array<string | undefined> = [];
    faux.setResponses([
      (_ctx, opts) => {
        seenReasoning.push(opts?.reasoning);
        return fauxAssistantMessage("状态：完成\nlow");
      },
      (_ctx, opts) => {
        seenReasoning.push(opts?.reasoning);
        return fauxAssistantMessage("状态：完成\nhigh");
      },
      (_ctx, opts) => {
        seenReasoning.push(opts?.reasoning);
        return fauxAssistantMessage("状态：完成\nwriter");
      },
      (_ctx, opts) => {
        seenReasoning.push(opts?.reasoning);
        return fauxAssistantMessage("状态：完成\nresumed");
      },
    ]);

    const dataDir = tempDir("pibot-effort-");
    const jobs = new Map<string, { id: string; botId: string; status: string }>();
    let seq = 0;
    let runDone: Promise<unknown> | undefined;
    const tool = createSubagentTool({
      botId: "main",
      dataDir,
      getJob: (id) => jobs.get(id),
      startTask: (_botId, _kind, _title, run) => {
        seq += 1;
        const id = `job-effort-${String(seq)}`;
        jobs.set(id, { id, botId: "main", status: "running" });
        runDone = run(new AbortController().signal, () => undefined, id).then((outcome) => {
          jobs.set(id, { id, botId: "main", status: outcome.status });
          return outcome;
        });
        return Promise.resolve({ id });
      },
      createChild: async (input) =>
        createInProcessChildSession({
          botId: "main",
          dataDir,
          model: "deepseek/deepseek-flash",
          thinkingLevel: "high",
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.sessionFile !== undefined ? { sessionFile: input.sessionFile } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          nativeProviders: [faux.provider],
        }),
    });

    await tool.execute("e1", { task: "显式 low", effort: "low" }, undefined, undefined, {} as never);
    await runDone;
    await tool.execute("e2", { task: "显式 high", background: false, effort: "high" }, undefined, undefined, {} as never);
    await tool.execute("e3", { task: "writer 忽略 effort", role: "writer", effort: "low" }, undefined, undefined, {} as never);
    await tool.execute(
      "e4",
      { task: "resume 忽略 effort", resume: "job-effort-1", background: false, effort: "low" },
      undefined,
      undefined,
      {} as never,
    );

    expect(seenReasoning).toEqual(["low", "high", "high", "high"]);
  });
});
