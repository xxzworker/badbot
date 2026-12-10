import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "@pibot/protocol";
import * as core from "@pibot/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserHandoverGate, createBrowserSecureFill, createBrowserTabLedger, createMcpToolDefinitions } from "@pibot/core";
import { openDb } from "@pibot/core";
import { createSessionFactory, browserOwnerTurn, pageNotice, reportSubagentActivity } from "./session-factory.js";

const stalePage = "主人刚在浏览器里操作过，页面可能变了。先看页面现在的样子（browser_snapshot），再决定下一步。";
function browserTools(trusted: boolean) {
  const gate = createBrowserHandoverGate();
  const tabs = { sync: vi.fn<() => Promise<void>>(async () => undefined), closeOwn: vi.fn(async () => undefined) };
  const remember = vi.fn<(signal?: AbortSignal) => Promise<void>>(async () => undefined);
  const turn = browserOwnerTurn(gate, tabs, remember);
  const call = vi.fn(async () => ({ content: [{ type: "text" as const, text: "pibot-url:https://example.com/login" }] }));
  const approve = vi.fn(async () => undefined);
  const tools = createMcpToolDefinitions({
    botId: "b", trustedServers: new Set(trusted ? ["browser"] : []), approvalGate: { ensureAlways: approve }, call,
    before: turn.beforeCall,
    tools: ["browser_click", "browser_snapshot", "browser_take_screenshot", "browser_tabs", "browser_navigate"].map((name) => ({ serverName: "browser", name, description: "", readOnly: ["browser_snapshot", "browser_take_screenshot", "browser_navigate"].includes(name), inputSchema: { type: "object" } })),
  });
  const secure = createBrowserSecureFill({ botId: "b", getSecret: () => ({ value: "hidden", site: "example.com" }), call, before: turn.before, approvalGate: { ensureAlways: approve } });
  const run = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const tool = name === "browser_secure_fill" ? secure.tool : tools.find((item) => item.name.endsWith(`__${name}`))!;
    return tool.execute("call", args, signal, undefined, {} as never);
  };
  const returned = () => gate.resolve(gate.current()!.handoverId, "returned");
  return { gate, tabs, turn, call, approve, run, returned, remember };
}

describe("browser owner turns", () => {
  it.each([false, true])("waits for clicks and fails once after return, including trusted servers (%s)", async (trusted) => {
    const h = browserTools(trusted);
    h.gate.take();
    let finished = false;
    const click = h.run("browser_click").finally(() => { finished = true; });
    const rejected = expect(click).rejects.toThrow(stalePage);
    await h.run("browser_snapshot");
    await h.run("browser_take_screenshot");
    await h.run("browser_tabs", { action: "list" });
    expect(finished).toBe(false);
    expect(h.call.mock.calls).toHaveLength(3);
    h.returned();
    await rejected;
    expect(h.call.mock.calls).toHaveLength(3);
    await h.run("browser_click");
    expect(h.call.mock.calls).toHaveLength(4);
    await h.turn.close();
    expect(h.tabs.sync.mock.calls).toEqual([["task"], ["owner"]]);
    if (trusted) expect(h.approve).not.toHaveBeenCalled();
  });

  it("notices a turn between calls once, including approval-free navigation", async () => {
    const h = browserTools(true);
    await h.run("browser_click");
    h.gate.take();
    h.returned();
    await h.run("browser_snapshot");
    await expect(h.run("browser_navigate")).rejects.toThrow(stalePage);
    expect(h.call.mock.calls).toHaveLength(2);
    await h.run("browser_navigate");
    await h.turn.close();
  });

  it("aborts a click while tab ownership is syncing after return", async () => {
    const h = browserTools(true);
    let release = (): void => {};
    h.tabs.sync.mockImplementationOnce(() => new Promise<void>((done) => { release = done; }));
    const taking = h.gate.take();
    await Promise.resolve();
    h.returned();
    const controller = new AbortController();
    const aborted = expect(h.run("browser_click", {}, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve();
    controller.abort();
    await aborted;
    expect(h.call).not.toHaveBeenCalled();
    release();
    await taking;
    await expect(h.run("browser_click")).rejects.toThrow(stalePage);
    await h.turn.close();
  });

  it("waits and aborts secure fill without typing or consuming the stale-page failure", async () => {
    const h = browserTools(true);
    const args = { fills: [{ target: "e1", secret: "password" }] };
    h.gate.take();
    const controller = new AbortController();
    const aborted = expect(h.run("browser_secure_fill", args, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await aborted;
    const fill = expect(h.run("browser_secure_fill", args)).rejects.toThrow(stalePage);
    await Promise.resolve();
    expect(h.call).not.toHaveBeenCalled();
    h.returned();
    await fill;
    await h.run("browser_secure_fill", args);
    expect(h.call.mock.calls).toHaveLength(3);
    await h.turn.close();
  });

  it("catches an owner turn during secure fill approval before typing", async () => {
    const h = browserTools(true);
    h.approve.mockImplementationOnce(async () => { h.gate.take(); h.returned(); });
    await expect(h.run("browser_secure_fill", { fills: [{ target: "e1", secret: "password" }] })).rejects.toThrow(stalePage);
    expect(h.call.mock.calls).toHaveLength(1);
    await h.turn.close();
  });

  it("reads the page's password fields once per task, after every owner turn, and while the owner holds the browser", async () => {
    const h = browserTools(false);
    await h.run("browser_snapshot");
    await h.run("browser_take_screenshot");
    expect(h.remember).toHaveBeenCalledTimes(1);
    await h.gate.take();
    await h.run("browser_snapshot");
    await h.run("browser_snapshot");
    expect(h.remember).toHaveBeenCalledTimes(3);
    h.returned();
    await h.run("browser_snapshot");
    await h.run("browser_snapshot");
    expect(h.remember).toHaveBeenCalledTimes(4);
    // A helper's own hand-over is no owner turn: the hand-over tool calls learnTyped itself.
    await h.turn.learnTyped();
    expect(h.remember).toHaveBeenCalledTimes(5);
    await h.turn.close();
  });

  async function ownerTabs() {
    const gate = createBrowserHandoverGate();
    const urls = ["https://example.com/task"];
    const closed: unknown[] = [];
    const tabs = createBrowserTabLedger({ call: async (_server, _tool, args) => {
      if (args["action"] === "close") closed.push(args["index"]);
      return { content: [{ type: "text", text: `### Result\n${urls.map((url, index) => `- ${String(index)}: [page](${url})`).join("\n")}` }] };
    } });
    await tabs.begin();
    const turn = browserOwnerTurn(gate, tabs, async () => undefined);
    urls.push("https://example.com/helper");
    await tabs.sync("task");
    await gate.take();
    urls.push("https://example.com/owner");
    return { gate, turn, closed };
  }

  it("closes only the helper's tab when it ends after an owner turn", async () => {
    const { gate, turn, closed } = await ownerTabs();
    gate.resolve(gate.current()!.handoverId, "returned");
    await turn.close();
    expect(closed).toEqual([1]);
  });

  it("ends a helper during an owner turn at once, leaving every tab open", async () => {
    const { gate, turn, closed } = await ownerTabs();
    await turn.close();
    expect(closed).toEqual([]);
    expect(gate.ownerHolds()).toBe(true);
  });
});

describe("reportSubagentActivity", () => {
  it("reports a run as started, each step, and finished on dispose, with one id", async () => {
    const events: ServerEvent[] = [];
    let page: string | undefined;
    const activity = reportSubagentActivity({ botId: "main", role: "browser", emit: (event) => events.push(event), notice: () => pageNotice(page) });
    const seen: string[] = [];
    const onProgress = activity.onProgress((text) => seen.push(text));
    let disposed = false;
    const child = activity.started({ dispose: async () => { disposed = true; } });
    onProgress("打开 github.com");
    onProgress("   ");
    page = "https://shop.example.com/checkout";
    onProgress(`点「${"很长的按钮".repeat(30)}」`);
    await child.dispose();

    expect(disposed).toBe(true);
    // The parent's own progress line still gets every call, blank ones included.
    expect(seen).toHaveLength(3);
    expect(events.map((event) => (event.type === "subagent.activity" ? [event.state, event.step, event.notice] : []))).toEqual([
      ["started", undefined, undefined],
      ["step", "打开 github.com", undefined],
      ["step", expect.stringMatching(/^点「很长的按钮.{0,74}$/), "付款页"],
      ["finished", undefined, "付款页"],
    ]);
    const ids = new Set(events.map((event) => (event.type === "subagent.activity" ? event.id : "")));
    expect(ids.size).toBe(1);
    expect(events[0]).toMatchObject({ type: "subagent.activity", botId: "main", role: "browser" });
  });

  it("reports a new frame as the same step, with the screen in every report, and none once finished", async () => {
    const events: ServerEvent[] = [];
    let frame: number | undefined;
    const activity = reportSubagentActivity({
      botId: "main",
      role: "desktop",
      emit: (event) => events.push(event),
      notice: () => undefined,
      screen: () => (frame === undefined ? undefined : { id: "host:a", name: "办公室 Mac", frame }),
    });
    activity.screenChanged();
    const child = activity.started({ dispose: async () => undefined });
    activity.onProgress(undefined)("点「保存」");
    frame = 1;
    activity.screenChanged();
    await child.dispose();
    activity.screenChanged();
    expect(events.map((event) => (event.type === "subagent.activity" ? [event.state, event.step, event.screen?.frame] : []))).toEqual([
      ["started", undefined, undefined],
      ["step", "点「保存」", undefined],
      ["screen", "点「保存」", 1],
      ["finished", undefined, 1],
    ]);
    expect(events.every((event) => event.type === "subagent.activity" && event.id === activity.id)).toBe(true);
  });

  it("names the default role when the call gave none", () => {
    const events: ServerEvent[] = [];
    reportSubagentActivity({ botId: "main", role: undefined, emit: (event) => events.push(event), notice: () => undefined }).started({ dispose: async () => undefined });
    expect(events[0]).toMatchObject({ role: "general", state: "started" });
  });
});

describe("pageNotice", () => {
  it("names payment and sign-in pages from the URL and nothing else", () => {
    expect(pageNotice("https://shop.example.com/cart/checkout")).toBe("付款页");
    expect(pageNotice("https://github.com/login")).toBe("登录页");
    expect(pageNotice("https://example.com/users/sign_in?next=/")).toBe("登录页");
    expect(pageNotice("https://auth.example.com/")).toBe("登录页");
    expect(pageNotice("https://example.com/authors/jane")).toBeUndefined();
    expect(pageNotice("https://example.com/blog/how-to-login-faster")).toBeUndefined();
    expect(pageNotice("not a url")).toBeUndefined();
    expect(pageNotice(undefined)).toBeUndefined();
  });
});

describe("createSessionFactory general child wiring", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("gives general non-browser MCP tools through mcpApprovalGate, excludes browser/desktop/nesting, and forwards parentContext + effort", async () => {
    core.registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-sf-subagent-"));
    dirs.push(dataDir);
    const db = openDb(":memory:");
    core.migrate(db);
    try {
      const approvals: Array<{ botId: string; command: string; reason: string }> = [];
      const mcpCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
      const mcpApprovalGate: core.TaskGrantGate = {
        ensureAlways: async (botId, command, reason) => {
          approvals.push({ botId, command, reason });
        },
      };
      const mcpTools = [
        ...createMcpToolDefinitions({
          botId: "main",
          trustedServers: new Set(),
          approvalGate: mcpApprovalGate,
          call: async (server, tool, args) => {
            mcpCalls.push({ server, tool, args });
            return { content: [{ type: "text", text: "issue #1" }] };
          },
          tools: [
            { serverName: "github", name: "create_issue", description: "create", readOnly: false, inputSchema: { type: "object", properties: { title: { type: "string" } } } },
            { serverName: "browser", name: "browser_click", description: "click", readOnly: false, inputSchema: { type: "object" } },
          ],
        }),
      ];
      const opened: Array<{ role?: string; effort?: core.SubagentEffort; toolNames: string[]; parentContext?: readonly core.BotContextMessage[] }> = [];
      const createdSubagentDeps: core.SubagentToolDeps[] = [];
      const wrappedCore = {
        ...core,
        createSubagentTools: (subDeps: core.SubagentToolDeps) => {
          createdSubagentDeps.push(subDeps);
          return core.createSubagentTools(subDeps);
        },
      };
      const botConfig = {
        id: "main",
        name: "主助手",
        avatar: null,
        persona: "",
        model: "fake/echo",
        machine: null,
        thinkingLevel: null,
        busyMode: "steer" as const,
        quietHours: null,
        capabilities: { web: true, image: false, shell: true, mcp: true, memory: true },
        createdAt: 1,
        updatedAt: 1,
      };
      const factory = createSessionFactory({
        core: wrappedCore,
        db,
        dataDir,
        workspaceDir: dataDir,
        skillsDir: dataDir,
        fakeModelEnabled: true,
        store: {
          bots: { get: () => botConfig, list: () => [botConfig], update: () => botConfig },
          settings: { get: () => undefined, set: () => undefined },
          usage: { add: () => undefined },
        } as never,
        secrets: { getApiKey: () => undefined, getSiteSecret: () => undefined },
        approvalGate: { ensureAlways: async () => undefined } as never,
        askUserGate: { open: () => undefined } as never,
        secretGate: { open: () => undefined } as never,
        handoverGate: core.createBrowserHandoverGate(),
        browserScreenReady: () => false,
        helperScreens: { open: () => ({ view: () => undefined, show: () => undefined }) } as never,
        emit: () => undefined,
        runLog: { info: () => undefined },
        getPool: () => ({ get: () => undefined }) as never,
        getRooms: () => undefined,
        asks: { createTool: () => core.createUpdatePlanTool({ setItems: () => undefined, getItems: () => [] }), cancelSent: () => [], listOpen: () => [] },
        askBridge: {},
        reactions: { add: () => [] } as never,
        jobRuntime: { get: () => undefined, list: () => [], startTask: async () => ({ id: "j1" }) } as never,
        scheduler: { add: async () => ({ ok: true as const, timer: {} as never }), cancel: async () => true, list: () => [], get: () => undefined, update: async () => ({ ok: true as const, timer: {} as never }) } as never,
        mcp: {
          list: () => [{ name: "github", enabled: true }, { name: "browser", enabled: true }],
          toolDefinitions: () => mcpTools,
          callTool: async () => ({ content: [] }),
        },
        sshExec: async () => ({ stdout: Buffer.from(""), stderr: Buffer.from(""), exitCode: 0 }),
        contextBudgetTokens: 128_000,
        mcpApprovalGate,
        ssh: {} as never,
        hostList: () => [],
        getBotEnvironment: () => ({
          botId: "main",
          bot: botConfig,
          model: "fake/echo",
          machine: undefined,
          caps: botConfig.capabilities,
          remoteMachine: undefined,
          cwd: dataDir,
        }),
        createBot: async () => ({ id: "x", name: "x" }),
        createWebToolsForBot: () => [],
        createShellToolsForBot: () => [],
        helperToolsFor: () => [core.createUpdatePlanTool({ setItems: () => undefined, getItems: () => [] })],
        openHelperChild: async (env, input) => {
          const child = await core.createInProcessChildSession({
            botId: env.botId,
            dataDir,
            model: env.model,
            tools: input.tools,
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(input.parentContext !== undefined ? { parentContext: input.parentContext } : {}),
            ...(input.effort !== undefined ? { effort: input.effort } : {}),
          });
          opened.push({
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(input.effort !== undefined ? { effort: input.effort } : {}),
            toolNames: child.getActiveToolNames(),
            ...(input.parentContext !== undefined ? { parentContext: input.parentContext } : {}),
          });
          // Exercise the wired non-browser MCP tool directly so we verify approval gating.
          const githubTool = input.tools.find((t) => t.name === "mcp__github__create_issue");
          if (githubTool !== undefined) {
            await githubTool.execute("mcp-1", { title: "bug" } as never, undefined, undefined, {} as never);
          }
          return child;
        },
        providerExtras: () => ({}),
        endpointConfig: () => undefined,
        getModelSettings: () => ({
          defaultModel: "fake/echo",
          fallbackModel: null,
          thinkingLevel: "off",
          subagentThinkingLevel: "high",
          enabledModels: {},
          contextBudgetTokens: 128_000,
          quietHours: null,
        }),
        recordUsage: () => undefined,
        writeMedia: () => ({ kind: "file", url: "/api/v1/media/x", name: "x" }),
      });

      const session = await factory("main");
      try {
        await session.prompt("你好");
        const deps = createdSubagentDeps[0];
        if (deps === undefined) throw new Error("expected subagent deps");
        const subagentTool = core.createSubagentTool(deps);

        // New general child: inherits parent turn, leaves effort to the setting, gets github MCP, excludes browser/desktop/nesting.
        await subagentTool.execute("run-1", { task: "建一个 issue", background: false }, undefined, undefined, {} as never);
        expect(opened[0]?.effort).toBeUndefined();
        expect(opened[0]?.toolNames).toContain("mcp__github__create_issue");
        expect(opened[0]?.toolNames).not.toContain("mcp__browser__browser_click");
        expect(opened[0]?.toolNames).not.toContain("desktop");
        expect(opened[0]?.toolNames).not.toContain("run_subagent");
        expect(JSON.stringify(opened[0]?.parentContext ?? [])).toContain("你好");
        expect(approvals).toHaveLength(1);
        expect(approvals[0]?.command).toContain("github.create_issue");
        expect(mcpCalls).toEqual([{ server: "github", tool: "create_issue", args: { title: "bug" } }]);

        // Explicit effort=high reaches openHelperChild.
        await subagentTool.execute("run-2", { task: "再查一次", background: false, effort: "high" }, undefined, undefined, {} as never);
        expect(opened[1]?.effort).toBe("high");

        // researcher gets neither MCP tools nor parentContext nor effort.
        await subagentTool.execute("run-3", { task: "调研", role: "researcher", effort: "low" }, undefined, undefined, {} as never);
        expect(opened[2]?.role).toBe("researcher");
        expect(opened[2]?.effort).toBeUndefined();
        expect(opened[2]?.parentContext).toBeUndefined();
        expect(opened[2]?.toolNames).not.toContain("mcp__github__create_issue");
      } finally {
        await session.dispose();
      }
    } finally {
      db.close();
    }
  });
});
