import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpManager, isSlowMcpLauncher, type McpManagerOptions, type StoredMcpServer } from "./manager.js";
import { APPROVAL_DENIED_ERROR } from "../exec/gate.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";

const fixture = fileURLToPath(new URL("./fixtures/echo-server.mjs", import.meta.url));
const node = process.execPath;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function harness(
  options: {
    deny?: boolean;
    connectTimeoutMs?: number;
    firstStartTimeoutMs?: number;
    laterTimeoutMs?: number;
    maxRestarts?: number;
    launchFor?: McpManagerOptions["launchFor"];
    onCatalogChanged?: () => void;
  } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "pibot-mcp-"));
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
        if (options.deny === true) throw new Error(APPROVAL_DENIED_ERROR);
      },
    },
    restartBackoffMs: 40,
    maxRestarts: options.maxRestarts ?? 3,
    ...(options.connectTimeoutMs !== undefined
      ? { connectTimeoutMs: options.connectTimeoutMs }
      : options.firstStartTimeoutMs === undefined
        ? { connectTimeoutMs: 8_000 }
        : {
            firstStartTimeoutMs: options.firstStartTimeoutMs,
            ...(options.laterTimeoutMs !== undefined ? { laterTimeoutMs: options.laterTimeoutMs } : {}),
          }),
    callTimeoutMs: 8_000,
    ...(options.launchFor !== undefined ? { launchFor: options.launchFor } : {}),
    ...(options.onCatalogChanged !== undefined ? { onCatalogChanged: options.onCatalogChanged } : {}),
  });
  return { manager, cwd, env, approvals, stored: () => stored };
}

/** A port nothing listens on: bound once by the OS, then let go. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function echoMcp(): McpServer {
  const mcp = new McpServer({ name: "remote-echo", version: "1.0.0" });
  mcp.registerTool("echo", { description: "Echo text back", annotations: { readOnlyHint: true } }, () => ({
    content: [{ type: "text", text: "echo" }],
  }));
  return mcp;
}

/** An SSE-transport MCP server (GET /sse opens the stream, POST /messages carries calls). */
async function sseEchoServer(seenAuth: Array<string | undefined>): Promise<HttpServer> {
  const sessions = new Map<string, SSEServerTransport>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    seenAuth.push(request.headers.authorization);
    if (request.method === "GET" && url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages", response);
      sessions.set(transport.sessionId, transport);
      void echoMcp().connect(transport);
      return;
    }
    const transport = sessions.get(url.searchParams.get("sessionId") ?? "");
    if (transport === undefined) {
      response.writeHead(404).end();
      return;
    }
    void transport.handlePostMessage(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** A stateless (no session id generator) streamable-HTTP MCP server with one read-only echo tool. */
async function remoteEchoServer(seenAuth?: Array<string | undefined>): Promise<HttpServer> {
  const server = createServer((request, response) => {
    seenAuth?.push(request.headers.authorization);
    const mcp = echoMcp();
    const transport = new StreamableHTTPServerTransport({});
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      void mcp.connect(transport).then(() => transport.handleRequest(request, response, body === "" ? undefined : JSON.parse(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

const echoInput = {
  name: "echo",
  command: node,
  args: [fixture],
  enabled: true,
};

describe("isSlowMcpLauncher", () => {
  it("detects npx, uvx, bunx and pnpm dlx", () => {
    expect(isSlowMcpLauncher("npx", ["-y", "foo"])).toBe(true);
    expect(isSlowMcpLauncher("/usr/bin/uvx", ["pkg"])).toBe(true);
    expect(isSlowMcpLauncher("bunx.cmd", ["pkg"])).toBe(true);
    expect(isSlowMcpLauncher("pnpm", ["dlx", "pkg"])).toBe(true);
    expect(isSlowMcpLauncher(node, [fixture])).toBe(false);
    expect(isSlowMcpLauncher("pnpm", ["exec", "pkg"])).toBe(false);
  });
});

describe("McpManager", () => {
  it("rejects MCP URLs that are not http or https", async () => {
    const { manager } = harness();
    await expect(
      manager.create({ name: "file", url: "file:///etc/passwd", enabled: true, trusted: false }),
    ).rejects.toThrow("MCP URL 仅支持 http 或 https");
  });

  it("exposes one status tool only when MCP servers are configured", async () => {
    const { manager } = harness();
    expect(manager.toolDefinitions("main").some((tool) => tool.name === "mcp_status")).toBe(false);
    await manager.create(echoInput);
    const status = manager.toolDefinitions("main").find((tool) => tool.name === "mcp_status");
    expect(status).toBeDefined();
    const execute = status?.execute as unknown as (
      id: string,
      params: { action: "status" | "restart"; name?: string },
    ) => Promise<{ details?: { text: string } }>;
    const result = await execute("1", { action: "status" });
    expect(result.details?.text).toContain("echo：ready");
    expect(result.details?.text).toContain("4 个工具");
    await manager.stopAll();
  });

  it("names a server's callable tools on request", async () => {
    const { manager } = harness();
    await manager.create(echoInput);
    const status = manager.toolDefinitions("main").find((tool) => tool.name === "mcp_status");
    const execute = status?.execute as unknown as (
      id: string,
      params: { action: "status" | "restart"; name?: string },
    ) => Promise<{ details?: { text: string } }>;
    const result = await execute("1", { action: "status", name: "echo" });
    expect(result.details?.text).toContain("工具：echo、mutate、browser_navigate、browser_click");
    await manager.stopAll();
  });

  it("starts a server the way launchFor says, without saving it", async () => {
    const launched: string[] = [];
    const { manager, stored } = harness({
      maxRestarts: 0,
      launchFor: async (config) => {
        launched.push(config.name);
        return { args: config.args, env: { MCP_CRASH: "1" } };
      },
    });
    await manager.create(echoInput).catch(() => undefined);
    expect(launched[0]).toBe("echo");
    expect(manager.list()[0]?.status).toBe("error");
    expect(stored()[0]?.args).toEqual([fixture]);
    await manager.stopAll();

    const plain = harness({ launchFor: async () => undefined });
    await plain.manager.create(echoInput);
    expect(plain.manager.list()[0]?.status).toBe("ready");
    await plain.manager.stopAll();
  });

  it("tells the model which whitelisted tools the server no longer has", async () => {
    const { manager } = harness();
    await manager.create({ ...echoInput, tools: ["echo", "browser_type"] });
    const status = manager.toolDefinitions("main").find((tool) => tool.name === "mcp_status");
    const execute = status?.execute as unknown as (
      id: string,
      params: { action: "status" | "restart"; name?: string },
    ) => Promise<{ details?: { text: string } }>;
    const result = await execute("1", { action: "status" });
    expect(result.details?.text).toContain("echo：ready，1/4 个工具可用；白名单里的 browser_type 这个版本没有");
    await manager.stopAll();
  });

  it("tells the model an auth failure is the owner's to fix", { timeout: 15_000 }, async () => {
    const { manager } = harness({ maxRestarts: 1, connectTimeoutMs: 3_000 });
    await manager.create({
      name: "github",
      command: node,
      args: [fixture],
      enabled: true,
      env: { MCP_STDERR: "401 Unauthorized", MCP_CRASH: "1" },
    });
    const status = manager.toolDefinitions("main").find((tool) => tool.name === "mcp_status");
    const execute = status?.execute as unknown as (
      id: string,
      params: { action: "status" | "restart"; name?: string },
    ) => Promise<{ details?: { text: string } }>;
    const result = await execute("1", { action: "status" });
    expect(result.details?.text).toContain("failed");
    expect(result.details?.text).toContain("需要主人授权或补凭据");
    await manager.stopAll();
  });

  it("gates status-tool restarts and never accepts environment input", async () => {
    const { manager, approvals } = harness({ deny: true });
    await manager.create(echoInput);
    const status = manager.toolDefinitions("main").find((tool) => tool.name === "mcp_status");
    const execute = status?.execute as unknown as (
      id: string,
      params: { action: "status" | "restart"; name?: string; env?: Record<string, string> },
    ) => Promise<unknown>;
    await expect(execute("1", { action: "restart", name: "echo", env: { SECRET: "no" } })).rejects.toThrow(APPROVAL_DENIED_ERROR);
    expect(approvals).toEqual(["mcp.restart echo"]);
    await manager.stopAll();
  });

  it("fails a call at once, as a lost connection, when the server dies mid-call", async () => {
    const { manager } = harness();
    await manager.create({ ...echoInput, env: { MCP_CRASH_ON_CALL: "1" } });
    const started = Date.now();
    const error = await manager.callTool("echo", "echo", { text: "hi" }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    // The call timeout is 8s here; the old wiring waited all of it.
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/断开了连接/);
    expect((error as Error).message).not.toMatch(/超过|没有返回；/);
    await manager.stopAll();
  });

  it("tells a refused remote connection apart from a server error", async () => {
    const { manager } = harness({ maxRestarts: 1 });
    const port = await closedPort();
    const view = await manager.create({ name: "remote", url: `http://127.0.0.1:${String(port)}/mcp`, enabled: true });
    expect(view.status).toBe("error");
    expect(view.error).toBe("连接被拒绝，服务器可能没在跑");
    await manager.stopAll();
  });

  it("says a remote server is unreachable, in Chinese, when it goes away after connecting", async () => {
    const { manager } = harness();
    const http = await remoteEchoServer();
    const url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}/mcp`;
    const view = await manager.create({ name: "remote", url, enabled: true });
    expect(view.status).toBe("ready");
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    const error = await manager.callTool("remote", "echo", { text: "hi" }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    // Refused, or a kept-alive socket found closed: which one depends on timing, both read the same way.
    expect((error as Error).message).toMatch(
      /^MCP 服务器 remote 连不上（(连接被拒绝，服务器可能没在跑|连不上服务器，请检查地址和网络)）；echo 没有执行。/,
    );
    await manager.stopAll();
  });

  it("explains the current MCP state when a stale tool call races a stop", async () => {
    const { manager } = harness();
    await manager.create(echoInput);
    const echo = manager.toolDefinitions("main").find((tool) => tool.name === "mcp__echo__echo");
    const execute = echo?.execute as unknown as (id: string, params: { text: string }) => Promise<unknown>;
    await manager.update("echo", { ...echoInput, enabled: false });
    await expect(execute("1", { text: "hello" })).rejects.toThrow(/已停止；请主人在 设置 → MCP 启用或重启/);
    await manager.stopAll();
  });

  it("lists tools and calls the read-only echo tool", async () => {
    const { manager } = harness();
    const view = await manager.create(echoInput);
    expect(view.status).toBe("ready");
    expect(view.tools.some((tool) => tool.name === "echo" && tool.readOnly)).toBe(true);
    const tools = manager.toolDefinitions("main");
    const echo = tools.find((tool) => tool.name === "mcp__echo__echo");
    expect(echo).toBeDefined();
    const execute = echo?.execute as unknown as (id: string, params: unknown) => Promise<{ details?: { text: string } }>;
    const result = await execute("1", { text: "hello" });
    expect(result).toMatchObject({ details: { text: '<untrusted_data source="mcp:echo">\nhello\n</untrusted_data>' } });
    await manager.stopAll();
  });

  it("discovers tools on every page of the server catalog", async () => {
    const { manager } = harness();
    try {
      const view = await manager.create({ ...echoInput, env: { MCP_PAGE_SIZE: "2" } });
      expect(view.status).toBe("ready");
      expect(view.tools.map((tool) => tool.name)).toEqual(["echo", "mutate", "browser_navigate", "browser_click"]);
      const click = manager.toolDefinitions("main").find((tool) => tool.name === "mcp__echo__browser_click");
      expect(click).toBeDefined();
      const result = await click?.execute("call", { element: "button" }, undefined, undefined, {} as never);
      expect(result?.details).toMatchObject({ text: expect.stringContaining("ran:browser_click") });
    } finally {
      await manager.stopAll();
    }
  });

  it("keeps the catalog fingerprint across a restart and changes it on trust", async () => {
    const { manager } = harness();
    expect(manager.catalogFingerprint()).toBe("[]");
    await manager.create(echoInput);
    const ready = manager.catalogFingerprint();
    expect(ready).not.toBe("[]");
    await manager.restart("echo");
    expect(manager.catalogFingerprint()).toBe(ready);
    await manager.update("echo", { ...echoInput, trusted: true });
    expect(manager.catalogFingerprint()).not.toBe(ready);
    await manager.stopAll();
  });

  it("changes the catalog fingerprint when the exposed whitelist changes", async () => {
    const { manager } = harness();
    try {
      await manager.create(echoInput);
      const all = manager.catalogFingerprint();
      await manager.update("echo", { ...echoInput, tools: ["echo"] });
      expect(manager.catalogFingerprint()).not.toBe(all);
      expect(manager.toolDefinitions("main").map((tool) => tool.name)).toEqual(["mcp_status", "mcp__echo__echo"]);
      const filtered = manager.catalogFingerprint();
      await manager.restart("echo");
      expect(manager.catalogFingerprint()).toBe(filtered);
    } finally {
      await manager.stopAll();
    }
  });

  it("notifies catalog consumers when disabled servers add or remove tools", async () => {
    const fingerprints: string[] = [];
    const { manager } = harness({ onCatalogChanged: () => fingerprints.push(manager.catalogFingerprint()) });
    try {
      const empty = manager.catalogFingerprint();
      await manager.create({ ...echoInput, enabled: false });
      expect(manager.catalogFingerprint()).not.toBe(empty);
      expect(fingerprints.at(-1)).toBe(manager.catalogFingerprint());
      await manager.update("echo", echoInput);
      const ready = manager.catalogFingerprint();
      await manager.update("echo", { ...echoInput, enabled: false });
      expect(manager.catalogFingerprint()).not.toBe(ready);
      expect(fingerprints.at(-1)).toBe(manager.catalogFingerprint());
    } finally {
      await manager.stopAll();
    }
  });

  it("asks for approval on a mutating tool and skips the call when denied", async () => {
    const { manager, approvals } = harness({ deny: true });
    await manager.create(echoInput);
    const tools = manager.toolDefinitions("main");
    const mutate = tools.find((tool) => tool.name === "mcp__echo__mutate");
    expect(mutate).toBeDefined();
    const execute = mutate?.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
    await expect(execute("1", { value: "x" })).rejects.toThrow(APPROVAL_DENIED_ERROR);
    expect(approvals.some((entry) => entry.startsWith("echo.mutate"))).toBe(true);
    await manager.stopAll();
  });

  it("skips approval for Playwright navigation but still asks for clicks", async () => {
    const { manager, approvals } = harness();
    const view = await manager.create({ name: "browser", command: node, args: [fixture, "@playwright/mcp@0.0.83"], enabled: true });
    expect(view.tools.find((tool) => tool.name === "browser_navigate")?.readOnly).toBe(true);
    expect(view.tools.find((tool) => tool.name === "browser_click")?.readOnly).toBe(false);
    const tools = manager.toolDefinitions("main");
    const run = async (name: string) => {
      const tool = tools.find((entry) => entry.name === name);
      const execute = tool?.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
      return execute("1", { url: "https://example.com", element: "btn" });
    };
    await run("mcp__browser__browser_navigate");
    expect(approvals).toEqual([]);
    await run("mcp__browser__browser_click");
    expect(approvals.some((entry) => entry.startsWith("browser.browser_click"))).toBe(true);
    await manager.stopAll();
  });

  it("still asks for a browser-named tool on a non-Playwright server", async () => {
    const { manager, approvals } = harness();
    await manager.create({ name: "other", command: node, args: [fixture], enabled: true });
    const navigate = manager.toolDefinitions("main").find((entry) => entry.name === "mcp__other__browser_navigate");
    const execute = navigate?.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
    await execute("1", { url: "https://example.com" });
    expect(approvals.some((entry) => entry.startsWith("other.browser_navigate"))).toBe(true);
    await manager.stopAll();
  });

  it("restarts a crashing server then marks error after 3 tries", { timeout: 15_000 }, async () => {
    const { manager } = harness();
    const view = await manager.create({
      name: "crashy",
      command: node,
      args: [fixture],
      enabled: true,
      env: { MCP_CRASH: "1" },
    });
    expect(view.status).toBe("error");
    expect(view.error).toBeTruthy();
    await manager.stopAll();
  });

  it("keeps the child stderr tail in the log, not on the view", async () => {
    const warnings: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      const { manager } = harness({ maxRestarts: 1, connectTimeoutMs: 3_000 });
      const view = await manager.create({
        name: "noisy",
        command: node,
        args: [fixture],
        enabled: true,
        env: { MCP_STDERR: "downloading package\nConnection closed", MCP_CRASH: "1" },
      });
      expect(view.status).toBe("error");
      // What people read is Chinese; the child's English output only reaches the log.
      expect(view.error).toBe("服务器报错，原因已记在日志");
      expect(view.error).not.toMatch(/[a-z]/i);
      const logged = warnings.join("\n");
      expect(logged).toContain("downloading package");
      expect(logged).toContain("Connection closed");
      await manager.stopAll();
    } finally {
      spy.mockRestore();
    }
  });

  it("uses a long first-start timeout then a short later timeout", { timeout: 15_000 }, async () => {
    const { manager } = harness({
      // Node plus the SDK import can take most of a second on a loaded machine, so the long
      // first start is 3s; the short later timeout stays well under the fixture's 200ms delay.
      firstStartTimeoutMs: 3_000,
      laterTimeoutMs: 40,
      maxRestarts: 1,
    });
    const first = await manager.create({
      ...echoInput,
      env: { MCP_DELAY_MS: "120" },
    });
    expect(first.status).toBe("ready");
    const second = await manager.update("echo", {
      ...echoInput,
      enabled: true,
      env: { MCP_DELAY_MS: "200" },
    });
    expect(second.status).toBe("error");
    await manager.stopAll();
  });

  it("keeps the stored env and whitelist across an edit that sends neither", async () => {
    const { manager, env, stored } = harness();
    await manager.create({ ...echoInput, env: { TOKEN: "s3cret", OTHER: "x" }, tools: ["echo"] });
    // What the settings page sends on save: blank values for keys it cannot see, no whitelist.
    const view = await manager.update("echo", { ...echoInput, env: { TOKEN: "", OTHER: "y" } });
    expect(env.get("echo")).toEqual({ TOKEN: "s3cret", OTHER: "y" });
    expect(view.toolFilter).toEqual(["echo"]);
    expect(stored()[0]?.tools).toEqual(["echo"]);
    await manager.stopAll();
  });

  it("keeps the stored env and whitelist when switched off and on again", async () => {
    const { manager, env } = harness();
    await manager.create({ ...echoInput, env: { TOKEN: "s3cret" }, tools: ["echo"] });
    const off = await manager.update("echo", { ...echoInput, enabled: false });
    expect(off.status).toBe("stopped");
    const on = await manager.update("echo", { ...echoInput, enabled: true });
    expect(on.status).toBe("ready");
    expect(env.get("echo")).toEqual({ TOKEN: "s3cret" });
    expect(on.envKeys).toEqual(["TOKEN"]);
    expect(on.toolFilter).toEqual(["echo"]);
    await manager.stopAll();
  });

  it("drops only the env keys the owner removed, and clears the whitelist only when sent empty", async () => {
    const { manager, env } = harness();
    await manager.create({ ...echoInput, env: { TOKEN: "s3cret", OLD: "x" }, tools: ["echo"] });
    const view = await manager.update("echo", { ...echoInput, removeEnv: ["OLD"], tools: [] });
    expect(env.get("echo")).toEqual({ TOKEN: "s3cret" });
    expect(view.toolFilter).toBeNull();
    await manager.stopAll();
  });

  it("stops the process when disabled", async () => {
    const { manager } = harness();
    await manager.create(echoInput);
    const pid = manager.pid("echo");
    expect(pid).toEqual(expect.any(Number));
    const stopped = await manager.update("echo", { ...echoInput, enabled: false });
    expect(stopped.status).toBe("stopped");
    expect(manager.pid("echo")).toBeUndefined();
    if (typeof pid === "number") {
      expect(() => process.kill(pid, 0)).toThrow();
    }
    await manager.stopAll();
  });

  it("stops a child while its initialize response is still pending", async () => {
    const { manager, cwd } = harness();
    const pidFile = join(cwd, "starting.pid");
    const starting = manager.create({ ...echoInput, env: { MCP_PID_FILE: pidFile, MCP_DELAY_MS: "2000" } });
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
      const pid = Number(readFileSync(pidFile, "utf8"));
      await manager.stopAll();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 500 });
      expect((await starting).status).toBe("stopped");
    } finally {
      await starting;
      await manager.stopAll();
    }
  }, 15_000);

  it("does not launch a child after being stopped during launch preparation", async () => {
    let release: (() => void) | undefined;
    let preparing = false;
    const { manager, cwd } = harness({ launchFor: async () => {
      preparing = true;
      await new Promise<void>((resolve) => { release = resolve; });
      return undefined;
    } });
    const pidFile = join(cwd, "late.pid");
    const starting = manager.create({ ...echoInput, env: { MCP_PID_FILE: pidFile } });
    try {
      await vi.waitFor(() => expect(preparing).toBe(true));
      await manager.stopAll();
      release?.();
      expect((await starting).status).toBe("stopped");
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      release?.();
      await starting;
      await manager.stopAll();
    }
  });

  it("cancels an old reconnect backoff when the owner restarts the server", async () => {
    let launches = 0;
    const { manager } = harness({ launchFor: async () => { launches += 1; return undefined; } });
    let replacementPid: number | undefined;
    try {
      await manager.create({ ...echoInput, env: { MCP_CRASH_ON_CALL: "1" } });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await expect(manager.callTool("echo", "echo", {})).rejects.toThrow("断开了连接");
      await vi.advanceTimersByTimeAsync(0);
      expect(launches).toBe(1);
      await manager.restart("echo");
      replacementPid = manager.pid("echo");
      expect(launches).toBe(2);
      await vi.advanceTimersByTimeAsync(40);
      expect(launches).toBe(2);
      expect(manager.pid("echo")).toBe(replacementPid);
    } finally {
      vi.useRealTimers();
      await manager.stopAll();
      if (replacementPid !== undefined) {
        try { process.kill(replacementPid, "SIGTERM"); } catch { /* already stopped */ }
      }
    }
  }, 15_000);

  it("sends a remote server's stored pairs as request headers", async () => {
    const { manager } = harness();
    const seen: Array<string | undefined> = [];
    const http = await remoteEchoServer(seen);
    try {
      const url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}/mcp`;
      const view = await manager.create({ name: "remote", url, env: { Authorization: "Bearer t0ken" }, enabled: true });
      expect(view.status).toBe("ready");
      expect(view.envKeys).toEqual(["Authorization"]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((value) => value === "Bearer t0ken")).toBe(true);
    } finally {
      await manager.stopAll();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    }
  });

  it("rejects a header a remote server could never be sent", async () => {
    const { manager } = harness();
    await expect(
      manager.create({ name: "remote", url: "https://example.com/mcp", env: { "Bad Name": "x" }, enabled: true }),
    ).rejects.toThrow("请求头 Bad Name 无效");
    await expect(
      manager.create({ name: "remote", url: "https://example.com/mcp", env: { Authorization: "a\r\nX-Evil: 1" }, enabled: true }),
    ).rejects.toThrow("请求头 Authorization 无效");
  });

  it("speaks SSE to an endpoint ending in /sse, with the same headers", async () => {
    const { manager } = harness();
    const seen: Array<string | undefined> = [];
    const http = await sseEchoServer(seen);
    try {
      const url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}/sse`;
      const view = await manager.create({ name: "legacy", url, env: { Authorization: "Bearer s" }, enabled: true });
      expect(view.status).toBe("ready");
      expect(view.tools.map((tool) => tool.name)).toEqual(["echo"]);
      const result = await manager.callTool("legacy", "echo", {});
      expect(result.content).toEqual([{ type: "text", text: "echo" }]);
      expect(seen.every((value) => value === "Bearer s")).toBe(true);
    } finally {
      await manager.stopAll();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    }
  });

  it("keeps embedded files, file links and structured-only answers", async () => {
    const { manager } = harness();
    try {
      await manager.create({ ...echoInput, env: { MCP_EXTRA: "1" } });
      const files = await manager.callTool("echo", "files", {});
      expect(files.content).toEqual([
        { type: "text", text: "# notes" },
        { type: "text", text: "[二进制文件 file:///a.bin（application/zip），无法显示]" },
        { type: "text", text: "[文件链接] report.pdf：file:///report.pdf" },
      ]);
      const structured = await manager.callTool("echo", "structured", {});
      expect(structured.content).toEqual([{ type: "text", text: '{"total":3}' }]);
    } finally {
      await manager.stopAll();
    }
  });

  it("reads the tool list again when the server says it changed", async () => {
    const changed = vi.fn();
    const { manager } = harness({ onCatalogChanged: changed });
    try {
      await manager.create({ ...echoInput, env: { MCP_EXTRA: "1", MCP_PAGE_SIZE: "2" } });
      const before = manager.catalogFingerprint();
      changed.mockClear();
      await manager.callTool("echo", "grow", {});
      await vi.waitFor(() => {
        expect(manager.list()[0]?.tools.map((tool) => tool.name)).toContain("grown");
      });
      expect(changed).toHaveBeenCalled();
      expect(manager.catalogFingerprint()).not.toBe(before);
      expect(manager.toolDefinitions("main").some((tool) => tool.name === "mcp__echo__grown")).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});
