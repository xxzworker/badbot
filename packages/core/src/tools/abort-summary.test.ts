/**
 * Every tool pibot registers is called with a signal that is already aborted, the way pi calls
 * the remaining tools of a turn after the owner pressed stop. Each one must end within a second:
 * AgentSession.abort() waits for the running tools, so a tool that ignores the signal pins the
 * whole session (see dk-abort-audit-report.md).
 *
 * Dependencies that can wait (fetch, MCP, ssh, a child session, a card) are fake and would hang
 * forever on purpose, so a tool that ignores the signal fails this test instead of passing it.
 */
import { memoryCardsRepo } from "../store/test-helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createAskUserGate, createAskUserTool } from "./ask-user.js";
import { createAttachFileTool } from "./attach-file.js";
import { createGenerateImageTool } from "./image.js";
import { createMessageRoomTool } from "./message-room.js";
import { createMessageUserTool } from "./message-user.js";
import { createReactTool } from "./react.js";
import { createRequestSecretGate, createRequestSecretTool } from "./request-secret.js";
import { createRoomAdminTools } from "./room-admin.js";
import { createBrowserSecureFill } from "./secure-fill.js";
import { createSubagentTools } from "./subagent.js";
import { createUpdatePlanTool } from "./update-plan.js";
import { createUpdateSelfTool } from "./update-self.js";
import { createUsageTool } from "./usage.js";
import { AskBotRuntime } from "../asks/runtime.js";
import { createWakeupTools } from "./wakeups.js";
import { createWatchVideoTool } from "./watch-video.js";
import { createWebTools } from "./web.js";
import { createMemoryTools } from "../memory/memory-tool.js";
import { createRecallMemoryTool } from "../memory/recall-memory-tool.js";
import { createSearchTools } from "../memory/search-tool.js";
import { createMcpStatusTool, createMcpToolDefinitions } from "../mcp/tools.js";
import { createShellToolDefinitions } from "../exec/shell-tools.js";
import { JobsRepo } from "../store/jobs-repo.js";
import { closeQuietly } from "../store/test-helpers.js";
import { migrate } from "../store/migrations.js";
import { openDb } from "../store/db.js";
import { JobRuntime } from "../jobs/runtime.js";
import { createJobTools } from "../jobs/tools.js";
import { createSshTool } from "../remote/tool.js";
import { createTaskGrant } from "../exec/task-grant.js";
import { createDesktopTool } from "../remote/desktop.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";

const SWEEP_BUDGET_MS = 1000;

const databases: DatabaseSync[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) closeQuietly(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-abort-"));
  dirs.push(dir);
  return dir;
}

function memoryDb(): DatabaseSync {
  const db = openDb(":memory:");
  databases.push(db);
  migrate(db);
  return db;
}

/** Resolves with how long the tool took, or "hung" when it outlived the budget. */
async function elapsed(promise: Promise<unknown>): Promise<number | "hung"> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"hung">((resolve) => {
    timer = setTimeout(() => resolve("hung"), SWEEP_BUDGET_MS);
  });
  try {
    return await Promise.race([promise.then(() => Date.now() - started, () => Date.now() - started), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A dependency that only ends when the abort signal reaches it, like a real network wait. */
function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return;
    if (signal.aborted) {
      reject(new Error("This operation was aborted"));
      return;
    }
    signal.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
  });
}

interface Sweep {
  tool: ToolDefinition;
  params: unknown;
}

function registry(dir: string): Sweep[] {
  const db = memoryDb();
  const aborted = new AbortController();
  aborted.abort();
  const signal = aborted.signal;
  const hangingFetch = (_input: string | URL, init?: RequestInit): Promise<Response> =>
    waitForAbort(init?.signal ?? signal);
  const hangingCall = (..._args: unknown[]): Promise<never> => waitForAbort(signal);
  const hangGate = {
    ensure: async (..._args: unknown[]): Promise<void> => await waitForAbort(signal),
    ensureAlways: async (..._args: unknown[]): Promise<void> => await waitForAbort(signal),
  };
  const hosts = [{ id: "box", name: "工作站", host: "10.0.0.3", port: 22, user: "dev", dir: "~" }];
  const jobRuntime = new JobRuntime({
    repo: new JobsRepo(db),
    dataDir: dir,
    workspaceDir: dir,
  });
  const mcpTools = createMcpToolDefinitions({
    botId: "b",
    tools: [
      {
        serverName: "browser",
        name: "snapshot",
        description: "",
        readOnly: false,
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
      },
    ],
    trustedServers: new Set(),
    approvalGate: hangGate,
    call: hangingCall,
    writeMedia: () => ({ kind: "image", url: "/m.png", name: "m.png", mimeType: "image/png" }),
  });
  const secureFill = createBrowserSecureFill({
    botId: "b",
    getSecret: () => ({ value: "s", site: "example.com" }),
    call: hangingCall,
    approvalGate: hangGate,
  });

  const askRuntime = new AskBotRuntime({
    dataDir: dir,
    listBots: () => [{ id: "helper", name: "助手" }],
    deliver: async () => await waitForAbort(signal),
    notice: () => undefined,
  });

  return [
    { tool: askRuntime.createTool("b"), params: { bot: "helper", message: "在吗", priority: true } },
    { tool: createUpdatePlanTool({ setItems: () => undefined, getItems: () => [] }), params: { items: [{ title: "x", status: "in_progress" }] } },
    ...createWakeupTools({
      botId: "b",
      add: async () => {
        throw new Error("not used");
      },
      cancel: async () => false,
      list: async () => [],
      get: async () => undefined,
      update: async () => {
        throw new Error("not used");
      },
      onChange: () => undefined,
    }).map((tool) => ({ tool, params: { at: "2030-01-01T00:00:00Z", text: "提醒我" } })),
    ...createMemoryTools({ store: db, botId: "b", dataDir: NO_BODIES }).map((tool) => ({
      tool,
      params: { action: "add", scope: "bot", text: "记住这个", source: "user_said" },
    })),
    ...createRecallMemoryTool({ store: db, botId: "b", dataDir: NO_BODIES }).map((tool) => ({ tool, params: { query: "记忆" } })),
    ...createSearchTools({ store: db, botId: "b" }).map((tool) => ({ tool, params: { query: "对话" } })),
    { tool: createUsageTool({ store: db }), params: {} },
    ...createWebTools({
      fetch: hangingFetch,
      resolve: async () => ["93.184.216.34"],
      getSearchConfig: () => ({ deepseekApiKey: "k" }),
    }).map((tool) => ({ tool, params: tool.name === "web_search" ? { query: "x" } : { url: "https://example.com/" } })),
    {
      tool: createWatchVideoTool({ cwd: dir, mediaDir: dir }),
      params: { path: "clip.mp4" },
    },
    {
      tool: createGenerateImageTool({
        fetch: hangingFetch,
        writeMedia: () => ({ kind: "image", url: "/m.png", name: "m.png", mimeType: "image/png" }),
        getConfig: () => ({ baseUrl: "https://api.example/v1", apiKey: "k" }),
      }),
      params: { prompt: "一只猫" },
    },
    ...createShellToolDefinitions({ botId: "b", cwd: dir }).map((tool) => ({
      tool,
      params:
        tool.name === "bash"
          ? { command: "sleep 30" }
          : tool.name === "read"
            ? { path: join(dir, "missing.txt") }
            : { path: join(tmpdir(), "outside-workspace.txt"), content: "x", oldText: "x", newText: "y" },
    })),
    {
      tool: createSshTool({
        botId: "b",
        listHosts: () => hosts,
        ssh: {
          run: async () => await waitForAbort(signal),
          readHead: async () => ({ data: Buffer.alloc(0), truncated: false, size: 0 }),
          writeOperations: () => ({ writeFile: async () => undefined }),
        },
        approvalGate: hangGate,
      }),
      params: { host: "box", command: "sleep 30" },
    },
    ...createJobTools(jobRuntime, "b").map((tool) => ({ tool, params: { id: "job-1" } })),
    { tool: createAttachFileTool({ cwd: dir, mediaDir: dir, mediaUrl: (name) => `/api/v1/media/${name}` }), params: { path: join(dir, "missing.png") } },
    ...createSubagentTools({
      botId: "b",
      createChild: async () => await waitForAbort(signal),
      dataDir: dir,
      getJob: () => undefined,
    }).map((tool) => ({
      tool,
      params: tool.name === "run_subagent" ? { task: "做一件事" } : { id: "sub-1", text: "继续" },
    })),
    ...(createRoomAdminTools({
      selfBotId: "b",
      listRooms: () => [],
      listBots: () => [{ id: "b", name: "主助手" }],
      createRoom: () => {
        throw new Error("not used");
      },
      updateRoom: () => {
        throw new Error("not used");
      },
    }) as ToolDefinition[]).map((tool) => ({ tool, params: { name: "新群", memberIds: ["b"] } })),
    { tool: createUpdateSelfTool({ update: () => ({ name: "主助手", avatar: null }) }), params: { name: "新名字" } },
    { tool: createMessageUserTool(), params: { text: "进展" } },
    { tool: createMessageRoomTool({ listRooms: () => [], post: () => undefined }), params: { text: "大家好" } },
    { tool: createReactTool({
      botId: "b",
      chatTarget: () => undefined,
      roomTarget: () => undefined,
      reactions: { add: () => [] },
      emit: () => undefined,
    }), params: { emoji: "👍" } },
    { tool: createMcpStatusTool({
      botId: "b",
      approvalGate: hangGate,
      getStatuses: () => [],
      restart: async () => {
        throw new Error("not used");
      },
    }), params: { action: "restart", name: "browser" } },
    ...mcpTools.map((tool) => ({ tool, params: { q: "hi" } })),
    { tool: secureFill.tool, params: { fills: [{ target: "e1", secret: "PW" }] } },
    {
      tool: createDesktopTool({
        botId: "b",
        listHosts: () => hosts,
        exec: async (_id, _command, options) => await waitForAbort(options.signal ?? signal),
        grant: createTaskGrant({ botId: "b", task: "看屏幕", gate: hangGate, describePlace: (place) => place }),
      }),
      params: { host: "box", action: "screenshot" },
    },
    // A card ends the turn on its own; a stopped turn must not open one.
    {
      tool: createAskUserTool({ botId: "b", gate: createAskUserGate({ repo: memoryCardsRepo() }) }),
      params: { question: "还等吗？", options: ["等", "不等"] },
    },
    {
      tool: createRequestSecretTool({ botId: "b", gate: createRequestSecretGate({ repo: memoryCardsRepo() }) }),
      params: { keyName: "OPENAI_API_KEY" },
    },
  ];
}

describe("every registered tool ends at once when the turn is already stopped", () => {
  it("returns within a second for each tool in the registry", async () => {
    const dir = tempDir();
    const sweeps = registry(dir);
    const names = sweeps.map((sweep) => sweep.tool.name);
    // The sweep is only worth something if it covers the whole loadout.
    expect(new Set(names).size).toBe(34);

    const controller = new AbortController();
    controller.abort();
    const slow: string[] = [];
    for (const sweep of sweeps) {
      const took = await elapsed(
        sweep.tool.execute("call", sweep.params as never, controller.signal, undefined, {} as never),
      );
      if (took === "hung" || took > SWEEP_BUDGET_MS) slow.push(`${sweep.tool.name}: ${String(took)}`);
    }
    expect(slow).toEqual([]);
  });

  it("covers every pibot tool name the session registers", async () => {
    const dir = tempDir();
    const names = new Set(registry(dir).map((sweep) => sweep.tool.name));
    for (const name of [
      "ask_bot",
      "update_plan",
      "memory",
      "recall_memory",
      "session_search",
      "usage",
      "web_search",
      "web_fetch",
      "watch_video",
      "generate_image",
      "bash",
      "read",
      "write",
      "edit",
      "ssh",
      "check_job",
      "stop_job",
      "attach_file",
      "run_subagent",
      "message_subagent",
      "check_subagent",
      "create_room",
      "update_room",
      "update_routine",
      "update_self",
      "message_user",
      "message_room",
      "react",
      "ask_user",
      "request_secret",
      "mcp_status",
      "mcp__browser__snapshot",
      "browser_secure_fill",
      "desktop",
    ]) {
      expect(names.has(name)).toBe(true);
    }
  });
});
