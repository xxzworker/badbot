import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createMcpManager, type StoredMcpServer } from "./manager.js";

/**
 * qa-memory-mcp: MCP servers that do not behave. Every case uses the local fixture
 * process (fixtures/qa-memory-mcp-server.mjs), so no network and no API key.
 * Findings are retained in the internal QA report.
 */

const fixture = fileURLToPath(new URL("./fixtures/qa-memory-mcp-server.mjs", import.meta.url));
const node = process.execPath;
const NAME = "qa";

const dirs: string[] = [];
const managers: Array<ReturnType<typeof createMcpManager>> = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try {
      await manager.stopAll();
    } catch {
      // the test may already have stopped it
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(
  options: {
    maxRestarts?: number;
    connectTimeoutMs?: number;
    callTimeoutMs?: number;
  } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "pibot-mcp-qa-"));
  dirs.push(cwd);
  let stored: StoredMcpServer[] = [];
  const env = new Map<string, Record<string, string>>();
  const approvals: string[] = [];
  const manager = createMcpManager({
    cwd,
    load: () => stored,
    save: (next) => {
      stored = next;
    },
    getEnv: (name) => env.get(name) ?? {},
    setEnv: (name, value) => {
      env.set(name, value);
    },
    deleteEnv: (name) => {
      env.delete(name);
    },
    approvalGate: {
      async ensureAlways(_botId, command) {
        approvals.push(command);
      },
    },
    restartBackoffMs: 20,
    maxRestarts: options.maxRestarts ?? 1,
    connectTimeoutMs: options.connectTimeoutMs ?? 8_000,
    callTimeoutMs: options.callTimeoutMs ?? 8_000,
  });
  managers.push(manager);
  return { manager, approvals, cwd };
}

function serverInput(env: Record<string, string> = {}): {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  env: Record<string, string>;
} {
  return { name: NAME, command: node, args: [fixture], enabled: true, env };
}

function tool(manager: ReturnType<typeof harness>["manager"], name: string): ToolDefinition {
  const found = manager.toolDefinitions("main").find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found;
}

interface ExecResult {
  details?: { text?: string };
  content: Array<{ type: string; text?: string }>;
}

async function run(
  manager: ReturnType<typeof harness>["manager"],
  name: string,
  params: unknown = {},
): Promise<ExecResult> {
  const execute = tool(manager, name).execute as unknown as (
    id: string,
    params: unknown,
  ) => Promise<ExecResult>;
  return execute("t1", params);
}

async function waitFor(status: string, manager: ReturnType<typeof harness>["manager"], timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (manager.list()[0]?.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`server never reached ${status}: ${manager.list()[0]?.status ?? "missing"}`);
}

describe("MCP: 服务器起不来", () => {
  it("marks the server failed, keeps the status tool, and says what to do next", { timeout: 20_000 }, async () => {
    const { manager } = harness({ maxRestarts: 1, connectTimeoutMs: 3_000 });
    const view = await manager.create({
      name: NAME,
      command: "/nonexistent/pibot-qa-mcp-binary",
      args: [],
      enabled: true,
      env: {},
    });

    expect(view.status).toBe("error");
    expect(view.tools).toEqual([]);
    console.log(`[qa-memory-mcp] missing command error: ${String(view.error)}`);
    // Fixed (qf-mcp-skills issue 12): the view reads Chinese; the OS text only reaches the log.
    expect(view.error).toBe("找不到命令，请检查配置里的命令和路径");
    expect(view.error).not.toMatch(/ENOENT|spawn/);

    const status = await run(manager, "mcp_status", { action: "status" });
    const text = status.details?.text ?? "";
    expect(text).toContain("failed");
    expect(text).toContain("可用 action=restart 重启一次");
    // The model must not see a raw stack trace, only the one-line error.
    expect(text).not.toContain("\n    at ");
    await manager.stopAll();
  });

  it("keeps only the status tool when nothing started", { timeout: 20_000 }, async () => {
    const { manager } = harness({ maxRestarts: 1, connectTimeoutMs: 3_000 });
    await manager.create({ name: NAME, command: "/nonexistent/pibot-qa-mcp-binary", args: [], enabled: true });
    expect(manager.toolDefinitions("main").map((entry) => entry.name)).toEqual(["mcp_status"]);
    await manager.stopAll();
  });
});

describe("MCP: 启动后崩溃", () => {
  it("exhausts the restart budget even when each child briefly becomes ready", { timeout: 15_000 }, async () => {
    const { manager } = harness({ maxRestarts: 3 });
    expect((await manager.create(serverInput({ MCP_EXIT_AFTER_READY: "40" }))).status).toBe("ready");
    await waitFor("error", manager, 5_000);
    expect(manager.pid(NAME)).toBeUndefined();
    expect(manager.list()[0]?.tools).toEqual([]);
    const recovered = await manager.update(NAME, serverInput({ MCP_EXIT_AFTER_READY: "0" }));
    expect(recovered.status).toBe("ready");
    expect((await run(manager, `mcp__${NAME}__echo`, { text: "recovered" })).details?.text).toContain("recovered");
  });

  it("drops the tools, reports failed, and comes back after a restart", { timeout: 30_000 }, async () => {
    const { manager } = harness({ maxRestarts: 1 });
    const view = await manager.create(serverInput({ MCP_EXIT_AFTER_READY: "40" }));
    expect(view.status).toBe("ready");
    expect(manager.toolDefinitions("main").some((entry) => entry.name === `mcp__${NAME}__echo`)).toBe(true);

    await waitFor("error", manager);
    const failed = manager.list()[0];
    expect(failed?.status).toBe("error");
    expect(failed?.tools).toEqual([]);
    expect(manager.toolDefinitions("main").some((entry) => entry.name === `mcp__${NAME}__echo`)).toBe(false);
    console.log(`[qa-memory-mcp] crash-after-ready error: ${String(failed?.error)}`);

    // Removing the crash switch and restarting recovers the catalog.
    const recovered = await manager.update(NAME, serverInput());
    expect(recovered.status).toBe("ready");
    expect(manager.toolDefinitions("main").some((entry) => entry.name === `mcp__${NAME}__echo`)).toBe(true);
    await manager.stopAll();
  });
});

describe("MCP: 超大结果", () => {
  it("truncates a 200k-character answer to the tool output budget", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput({ MCP_HUGE_CHARS: "200000" }));
    const result = await run(manager, `mcp__${NAME}__huge`);
    const text = result.details?.text ?? "";

    console.log(`[qa-memory-mcp] huge tool result: ${String(text.length)} chars returned of 200000`);
    // MAX_TOOL_OUTPUT_CHARS is 4000 and the fence adds a few lines.
    expect(text.length).toBeLessThan(4_200);
    expect(text).toContain("<untrusted_data");
    // Fixed (qf-mcp-skills issue 10): the cut marker is Chinese, like the rest of the UI.
    expect(text).toContain("…（已截断）");
    expect(text).not.toContain("(truncated)");
    await manager.stopAll();
  });
});

describe("MCP: 返回格式错误", () => {
  it("surfaces a malformed content field as a thrown SDK error", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput());

    let message = "";
    try {
      await run(manager, `mcp__${NAME}__badcontent`);
      throw new Error("expected the call to fail");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    console.log(`[qa-memory-mcp] malformed content error: ${message}`);
    // Fixed (qf-mcp-skills issue 2): one short Chinese line instead of the SDK's JSON dump.
    expect(message).toBe(
      `MCP 服务器 ${NAME} 返回了无法解析的结果（badcontent）；先别重试同一调用，请主人看看这个服务器。`,
    );
    expect(message).not.toMatch(/expected|invalid|\{|\[/i);
    // The connection survives; only the call failed.
    expect((await run(manager, `mcp__${NAME}__echo`, { text: "still here" })).details?.text).toContain("still here");
    await manager.stopAll();
  });

  it("reports a text block with a non-string body as an error, not as text", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput());
    await expect(run(manager, `mcp__${NAME}__badtype`)).rejects.toThrow();
    await manager.stopAll();
  });

  it("handles an empty content array", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput());
    const result = await run(manager, `mcp__${NAME}__empty`);
    // Fixed (qf-mcp-skills issue 11): an empty answer is no longer an empty text block.
    expect(result.details?.text ?? result.content[0]?.text ?? "").toBe("工具没有返回内容");
    await manager.stopAll();
  });

  it("reports an image result that cannot be stored", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput());
    const text = (await run(manager, `mcp__${NAME}__image`)).details?.text ?? "";
    expect(text).toContain("[截图已生成，但媒体存储未配置]");
    await manager.stopAll();
  });

  it("keeps the auth hint in Chinese for an isError result", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput());
    const text = (await run(manager, `mcp__${NAME}__autherr`)).details?.text ?? "";
    expect(text).toContain("401 Unauthorized");
    expect(text).toContain("需要主人授权或补凭据");
    await manager.stopAll();
  });
});

describe("MCP: 工具名冲突", () => {
  it("gives colliding tool names distinct, callable mcp__ names", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput());
    const names = manager
      .toolDefinitions("main")
      .map((entry) => entry.name)
      .filter((name) => name.startsWith(`mcp__${NAME}__`));

    expect(names).toContain(`mcp__${NAME}__do_thing`);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((name) => name.includes("do_thing")).length).toBe(3);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(64);

    const results: string[] = [];
    for (const name of names.filter((entry) => entry.includes("do_thing")).sort()) {
      results.push((await run(manager, name)).details?.text ?? "");
    }
    // Each suffixed name still calls the tool the server actually exposes.
    expect(new Set(results).size).toBe(3);
    for (const text of results) expect(text).toContain("ran:do");
    await manager.stopAll();
  });
});

describe("MCP: 调用超时", () => {
  it("gives up on a slow tool, keeps the connection, and still works afterwards", { timeout: 20_000 }, async () => {
    const { manager } = harness({ callTimeoutMs: 300 });
    await manager.create(serverInput({ MCP_SLOW_MS: "60000" }));

    const startedAt = Date.now();
    let message = "";
    try {
      await run(manager, `mcp__${NAME}__slow`);
      throw new Error("expected the call to time out");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    const elapsed = Date.now() - startedAt;
    console.log(`[qa-memory-mcp] call timeout after ${String(elapsed)}ms: ${message}`);
    expect(elapsed).toBeLessThan(5_000);
    // Fixed (qf-mcp-skills issue 3): the SDK's English timeout is now one Chinese line.
    expect(message).toBe(
      `MCP 服务器 ${NAME} 的 slow 超过 300 毫秒没有返回；先别重试同一调用，换别的办法或问主人。`,
    );
    expect(message).not.toContain("Request timed out");

    expect((await run(manager, `mcp__${NAME}__echo`, { text: "after timeout" })).details?.text).toContain(
      "after timeout",
    );
    await manager.stopAll();
  });
});

describe("MCP: 停止时调用及时结束", () => {
  it("settles an in-flight call as soon as the server is stopped", { timeout: 20_000 }, async () => {
    const { manager } = harness();
    await manager.create(serverInput({ MCP_SLOW_MS: "60000" }));

    const pending = manager.callTool(NAME, "slow", {});
    // Attach the outcome handler right away: the rejection can land while stopAll is still running.
    const settled = pending.then(
      () => ({ ok: true, message: "" }),
      (error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : String(error) }),
    );
    // Let the request reach the child process before stopping it.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const stopStartedAt = Date.now();
    await manager.stopAll();
    const stopMs = Date.now() - stopStartedAt;
    const outcome = await settled;
    const elapsed = Date.now() - stopStartedAt;
    console.log(
      `[qa-memory-mcp] stop settled in ${String(elapsed)}ms (stopAll ${String(stopMs)}ms): ${outcome.message}`,
    );
    expect(outcome.ok).toBe(false);
    // The call must already be settled when stopAll returns, not linger until callTimeoutMs.
    expect(elapsed - stopMs).toBeLessThan(500);
    expect(outcome.message).toContain("已停止；请主人在 设置 → MCP 启用或重启");

    let unavailable = "";
    try {
      await manager.callTool(NAME, "echo", { text: "x" });
    } catch (error) {
      unavailable = error instanceof Error ? error.message : String(error);
    }
    expect(unavailable).toContain("已停止；请主人在 设置 → MCP 启用或重启");
  });
});
