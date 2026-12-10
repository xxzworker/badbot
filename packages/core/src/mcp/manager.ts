import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Attachment, McpServerInput, McpServerView } from "@pibot/protocol";
import type { ToolDefinition as PiToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  McpConfigError,
  errorText,
  isCallTimeout,
  isConnectionClosed,
  isMalformedToolResult,
  isNetworkFailure,
  logMcpRawError,
  mcpErrorSummary,
} from "./errors.js";
import {
  createMcpStatusTool,
  createMcpToolDefinitions,
  mcpErrorNeedsAuth,
  type McpApprovalGate,
  type McpCallHooks,
  type McpDiscoveredTool,
  type McpToolServerStatus,
} from "./tools.js";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** An HTTP header name (RFC 9110 token); a remote server's stored pairs are sent as headers. */
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
export const MCP_SETTINGS_KEY = "mcp_servers";
export const MCP_BROWSER_SETUP_HINT =
  "浏览器未安装。请在服务器执行 npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium；Docker 请使用 --build-arg WITH_BROWSER=1 构建镜像。";
const DEFAULT_FIRST_START_TIMEOUT_MS = 120_000;
const DEFAULT_LATER_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_BACKOFF_MS = 500;
const STDERR_TAIL_LINES = 20;

/** npx/uvx/bunx/pnpm dlx often download on launch and need the long first-start timeout. */
export function isSlowMcpLauncher(command: string | null, args: readonly string[]): boolean {
  if (command === null || command === "") return false;
  const base = command.split(/[/\\]/).pop() ?? command;
  const name = base.replace(/\.(cmd|exe)$/i, "").toLowerCase();
  if (name === "npx" || name === "uvx" || name === "bunx") return true;
  return name === "pnpm" && args[0] === "dlx";
}

/**
 * Playwright MCP marks these as mutating, but they only move the browser, so they skip the approval card.
 * Clicks, typing and evaluate stay gated. Keyed on the package in args, not the editable server name.
 */
const PLAYWRIGHT_NAVIGATION_TOOLS = new Set(["browser_navigate", "browser_navigate_back", "browser_close"]);

function isPlaywrightMcp(args: readonly string[]): boolean {
  return args.some((arg) => arg === "@playwright/mcp" || arg.startsWith("@playwright/mcp@"));
}

export interface StoredMcpServer {
  name: string;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  trusted: boolean;
  /** null means every discovered tool; otherwise only these names are exposed. */
  tools?: string[] | null;
}

export interface McpManagerOptions {
  cwd: string;
  load: () => StoredMcpServer[];
  save: (servers: StoredMcpServer[]) => void;
  getEnv: (name: string) => Record<string, string>;
  setEnv: (name: string, env: Record<string, string>) => void;
  deleteEnv: (name: string) => void;
  approvalGate: McpApprovalGate;
  onCatalogChanged?: () => void;
  /** When set, overrides first/later initialize timeouts (tests). */
  connectTimeoutMs?: number;
  firstStartTimeoutMs?: number;
  laterTimeoutMs?: number;
  callTimeoutMs?: number;
  maxRestarts?: number;
  restartBackoffMs?: number;
  /** Persist MCP image results through the server's media writer. */
  writeMedia?: (fileName: string, bytes: Uint8Array, mimeType: string) => Attachment;
  /**
   * How a stdio server is actually started, when that differs from its stored config: the browser
   * runs on a screen the owner can watch when the server has one. Not saved, so the stored config
   * still works on a server without one.
   */
  launchFor?: (config: StoredMcpServer) => Promise<{ args: string[]; env: Record<string, string> } | undefined>;
}

interface LiveServer {
  config: StoredMcpServer;
  status: McpServerView["status"];
  /** Chinese one-liner shown to the owner and the model. */
  error: string | undefined;
  /** Raw SDK/OS text, kept for auth detection and the log only. */
  errorDetail: string | undefined;
  tools: McpDiscoveredTool[];
  client: Client | undefined;
  transport: (Transport & { pid?: number | null; close(): Promise<void> }) | undefined;
  /** Automatic failures since an explicit start/restart; briefly becoming ready does not renew the budget. */
  failures: number;
  stopping: boolean;
  generation: number;
  everReady: boolean;
  stderrLines: string[];
}

function cloneConfig(config: StoredMcpServer): StoredMcpServer {
  return {
    name: config.name,
    command: config.command,
    args: [...config.args],
    url: config.url,
    enabled: config.enabled,
    trusted: config.trusted,
    tools: config.tools === undefined || config.tools === null ? null : [...config.tools],
  };
}

export function parseStoredMcpServers(raw: unknown): StoredMcpServer[] {
  if (!Array.isArray(raw)) return [];
  const servers: StoredMcpServer[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = record["name"];
    if (typeof name !== "string" || !NAME_RE.test(name)) continue;
    const args = Array.isArray(record["args"])
      ? record["args"].filter((entry): entry is string => typeof entry === "string")
      : [];
    const command = record["command"];
    const url = record["url"];
    const rawTools = record["tools"];
    const tools = Array.isArray(rawTools)
      ? [...new Set(rawTools.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== ""))]
      : [];
    servers.push({
      name,
      command: typeof command === "string" && command !== "" ? command : null,
      args,
      url: typeof url === "string" && url !== "" ? url : null,
      enabled: record["enabled"] === true,
      trusted: record["trusted"] === true,
      tools: tools.length === 0 ? null : tools,
    });
  }
  return servers;
}

export function createMcpManager(options: McpManagerOptions): McpManager {
  return new McpManager(options);
}

export class McpManager {
  private readonly cwd: string;
  private readonly load: () => StoredMcpServer[];
  private readonly save: (servers: StoredMcpServer[]) => void;
  private readonly getEnv: (name: string) => Record<string, string>;
  private readonly setEnv: (name: string, env: Record<string, string>) => void;
  private readonly deleteEnv: (name: string) => void;
  private readonly approvalGate: McpApprovalGate;
  private readonly launchFor: McpManagerOptions["launchFor"];
  private readonly onCatalogChanged: () => void;
  private readonly connectTimeoutOverride: number | undefined;
  private readonly firstStartTimeoutMs: number;
  private readonly laterTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly restartBackoffMs: number;
  private readonly writeMedia: ((fileName: string, bytes: Uint8Array, mimeType: string) => Attachment) | undefined;
  private readonly live = new Map<string, LiveServer>();
  /** Calls still waiting on a server, so stopping it ends them instead of waiting for the timeout. */
  private readonly inFlight = new Map<string, Set<AbortController>>();

  constructor(options: McpManagerOptions) {
    this.cwd = options.cwd;
    this.load = options.load;
    this.save = options.save;
    this.getEnv = options.getEnv;
    this.setEnv = options.setEnv;
    this.deleteEnv = options.deleteEnv;
    this.approvalGate = options.approvalGate;
    this.launchFor = options.launchFor;
    this.onCatalogChanged = options.onCatalogChanged ?? ((): void => undefined);
    this.connectTimeoutOverride = options.connectTimeoutMs;
    this.firstStartTimeoutMs = options.firstStartTimeoutMs ?? DEFAULT_FIRST_START_TIMEOUT_MS;
    this.laterTimeoutMs = options.laterTimeoutMs ?? DEFAULT_LATER_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.restartBackoffMs = options.restartBackoffMs ?? DEFAULT_BACKOFF_MS;
    this.writeMedia = options.writeMedia;
  }

  async startAll(): Promise<void> {
    const configs = this.load();
    await Promise.all(configs.map((config) => this.ensureLive(config, config.enabled)));
  }

  async stopAll(): Promise<void> {
    const names = [...this.live.keys()];
    await Promise.all(names.map((name) => this.stopLive(name)));
  }

  list(): McpServerView[] {
    const configs = this.load();
    return configs.map((config) => this.toView(config));
  }

  pid(name: string): number | undefined {
    const live = this.live.get(name);
    const pid = live?.transport?.pid;
    return typeof pid === "number" ? pid : undefined;
  }

  async create(input: McpServerInput): Promise<McpServerView> {
    const config = this.parseInput(input);
    const servers = this.load();
    if (servers.some((server) => server.name === config.name)) {
      throw new McpConfigError("conflict", `MCP 服务器 ${config.name} 已存在`);
    }
    servers.push(config);
    this.save(servers);
    if (input.env !== undefined) this.setEnv(config.name, input.env);
    await this.ensureLive(config, config.enabled);
    return this.toView(config);
  }

  async update(name: string, input: McpServerInput): Promise<McpServerView> {
    const servers = this.load();
    const index = servers.findIndex((server) => server.name === name);
    if (index < 0) {
      throw new McpConfigError("not_found", `未找到 MCP 服务器：${name}`);
    }
    const parsed = this.parseInput({ ...input, name });
    // An edit or an on/off switch says nothing about the whitelist; only a list it sends replaces it.
    if (input.tools === undefined) parsed.tools = servers[index]?.tools ?? null;
    servers[index] = parsed;
    this.save(servers);
    if (input.env !== undefined || input.removeEnv !== undefined) {
      this.setEnv(name, mergedEnv(this.getEnv(name), input.env ?? {}, input.removeEnv ?? []));
    }
    await this.stopLive(name);
    await this.ensureLive(parsed, parsed.enabled);
    return this.toView(parsed);
  }

  async delete(name: string): Promise<void> {
    const existing = this.load();
    if (!existing.some((server) => server.name === name)) {
      throw new McpConfigError("not_found", `未找到 MCP 服务器：${name}`);
    }
    this.save(existing.filter((server) => server.name !== name));
    this.deleteEnv(name);
    await this.stopLive(name);
    this.onCatalogChanged();
  }

  async restart(name: string): Promise<McpServerView> {
    const config = this.load().find((server) => server.name === name);
    if (config === undefined) {
      throw new McpConfigError("not_found", `未找到 MCP 服务器：${name}`);
    }
    await this.stopLive(name);
    if (config.enabled) {
      const live = this.liveOf(config);
      live.failures = 0;
      await this.connectLive(live);
    }
    return this.toView(config);
  }

  /**
   * Everything a session's MCP tools are built from. Status flaps (a reconnect, another server coming up
   * with nothing new) keep the same value, so callers can skip rebuilding sessions and keep the prompt cache.
   */
  catalogFingerprint(): string {
    const entries: unknown[] = this.load().length === 0 ? [] : ["mcp_status"];
    for (const live of this.live.values()) {
      if (live.status !== "ready") continue;
      const allowed = live.config.tools;
      entries.push([
        live.config.name,
        live.config.trusted,
        live.tools
          .filter((tool) => allowed === undefined || allowed === null || allowed.includes(tool.name))
          .map((tool) => [tool.name, tool.description, tool.inputSchema, tool.readOnly]),
      ]);
    }
    return JSON.stringify(entries);
  }

  /** `redact` masks text the servers return (the browser child hides filled secrets). */
  toolDefinitions(botId: string, options: { redact?: (text: string) => string } & McpCallHooks = {}): PiToolDefinition[] {
    const tools: McpDiscoveredTool[] = [];
    const trusted = new Set<string>();
    for (const live of this.live.values()) {
      if (live.config.trusted) trusted.add(live.config.name);
      if (live.status === "ready") {
        const allowed = live.config.tools;
        tools.push(...live.tools.filter((tool) => allowed === undefined || allowed === null || allowed.includes(tool.name)));
      }
    }
    const definitions = createMcpToolDefinitions({
      botId,
      tools,
      trustedServers: trusted,
      ...(this.writeMedia !== undefined ? { writeMedia: this.writeMedia } : {}),
      approvalGate: this.approvalGate,
      call: (serverName, toolName, args, signal) => this.callTool(serverName, toolName, args, signal),
      ...options,
    });
    if (this.load().length === 0) return definitions;
    return [
      createMcpStatusTool({
        botId,
        approvalGate: this.approvalGate,
        getStatuses: () => this.toolStatuses(),
        restart: (name) => this.restart(name),
      }),
      ...definitions,
    ];
  }

  private parseInput(input: McpServerInput): StoredMcpServer {
    if (!NAME_RE.test(input.name)) {
      throw new McpConfigError("validation", "名称需为 1–32 位小写字母、数字或短横线", {
        name: "名称需为 1–32 位小写字母、数字或短横线",
      });
    }
    const command = input.command?.trim() ?? "";
    const url = input.url?.trim() ?? "";
    if (command === "" && url === "") {
      throw new McpConfigError("validation", "请填写命令或 URL", {
        command: "请填写命令或 URL",
      });
    }
    if (url !== "") {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        throw new McpConfigError("validation", "MCP URL 无效", { url: "MCP URL 无效" });
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new McpConfigError("validation", "MCP URL 仅支持 http 或 https", {
          url: "MCP URL 仅支持 http 或 https",
        });
      }
      const badHeader = Object.entries(input.env ?? {}).find(
        ([key, value]) => !HEADER_NAME_RE.test(key) || /[\r\n]/.test(value),
      );
      if (badHeader !== undefined) {
        throw new McpConfigError("validation", `请求头 ${badHeader[0]} 无效`, { env: `请求头 ${badHeader[0]} 无效` });
      }
    }
    return {
      name: input.name,
      command: command === "" ? null : command,
      args: input.args ?? [],
      url: url === "" ? null : url,
      enabled: input.enabled,
      trusted: input.trusted === true,
      tools:
        input.tools === undefined || input.tools.length === 0
          ? null
          : [...new Set(input.tools.filter((tool) => tool.trim() !== ""))],
    };
  }

  private liveOf(config: StoredMcpServer): LiveServer {
    const existing = this.live.get(config.name);
    if (existing !== undefined) {
      existing.config = cloneConfig(config);
      return existing;
    }
    const created: LiveServer = {
      config: cloneConfig(config),
      status: "stopped",
      error: undefined,
      errorDetail: undefined,
      tools: [],
      client: undefined,
      transport: undefined,
      failures: 0,
      stopping: false,
      generation: 0,
      everReady: false,
      stderrLines: [],
    };
    this.live.set(config.name, created);
    return created;
  }

  private async ensureLive(config: StoredMcpServer, start: boolean): Promise<void> {
    const live = this.liveOf(config);
    if (!start) {
      await this.stopLive(config.name);
      this.onCatalogChanged();
      return;
    }
    live.failures = 0;
    await this.connectLive(live);
  }

  private initializeTimeoutMs(live: LiveServer): number {
    if (this.connectTimeoutOverride !== undefined) return this.connectTimeoutOverride;
    if (!live.everReady || isSlowMcpLauncher(live.config.command, live.config.args)) {
      return this.firstStartTimeoutMs;
    }
    return this.laterTimeoutMs;
  }

  /**
   * Split one failure into what people read (Chinese, one line) and what the log keeps
   * (`message` plus the child's stderr tail, often English and multi-line).
   */
  private failMessage(live: LiveServer, error: unknown): { summary: string; detail: string } {
    const message = errorText(error);
    if (live.config.name === "browser" && /browser|chromium|executable/i.test(message) && /install|not found|missing|exist/i.test(message)) {
      return { summary: MCP_BROWSER_SETUP_HINT, detail: message };
    }
    const tail = live.stderrLines.slice(-STDERR_TAIL_LINES);
    const detail = tail.length === 0 ? message : [message, ...tail].join("\n");
    logMcpRawError(live.config.name, undefined, detail);
    return { summary: mcpErrorSummary(message, detail), detail };
  }

  private async connectLive(live: LiveServer): Promise<void> {
    live.stopping = false;
    while (!live.stopping) {
      live.generation += 1;
      const generation = live.generation;
      live.status = "starting";
      live.error = undefined;
      live.stderrLines = [];
      const timeoutMs = this.initializeTimeoutMs(live);
      try {
        const opened = await this.openClient(live, timeoutMs, generation);
        if (opened === undefined) return;
        const { client, transport } = opened;
        if (generation !== live.generation || live.stopping) {
          await this.closeQuietly(client, transport);
          return;
        }
        live.client = client;
        live.transport = transport;
        const tools = await this.listTools(live, client, timeoutMs);
        if (generation !== live.generation || live.stopping) return;
        live.tools = tools;
        live.status = "ready";
        live.everReady = true;
        // Through the client, not transport.onclose: the client chains its own handler there, the one
        // that fails the calls still waiting, and replacing it left them hanging until the call timeout.
        client.onclose = () => {
          if (live.stopping || generation !== live.generation) return;
          void this.reconnectAfterClose(live, new Error("MCP 进程已退出"));
        };
        this.onCatalogChanged();
        return;
      } catch (error) {
        if (generation !== live.generation || live.stopping) return;
        live.failures += 1;
        await this.closeQuietly(live.client, live.transport);
        if (generation !== live.generation || live.stopping) return;
        live.client = undefined;
        live.transport = undefined;
        live.tools = [];
        if (live.failures >= this.maxRestarts) {
          const failure = this.failMessage(live, error);
          live.status = "error";
          live.error = failure.summary;
          live.errorDetail = failure.detail;
          this.onCatalogChanged();
          return;
        }
        await delay(this.restartBackoffMs);
        if (generation !== live.generation || live.stopping) return;
      }
    }
  }

  private async listTools(live: LiveServer, client: Client, timeoutMs: number): Promise<McpDiscoveredTool[]> {
    const tools: McpDiscoveredTool[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const listed = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout: timeoutMs });
      tools.push(...listed.tools.map((tool) => ({
        serverName: live.config.name,
        name: tool.name,
        description: tool.description ?? "",
        readOnly:
          tool.annotations?.readOnlyHint === true ||
          (isPlaywrightMcp(live.config.args) && PLAYWRIGHT_NAVIGATION_TOOLS.has(tool.name)),
        inputSchema: tool.inputSchema,
      })));
      cursor = listed.nextCursor;
      if (cursor !== undefined) {
        if (cursors.has(cursor)) throw new Error("MCP 工具目录返回了重复的分页游标");
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
    return tools;
  }

  /**
   * The server said its tool list changed (a plugin loaded, a login finished). Read it again, all
   * pages, so sessions see the new list; a failed read keeps the list it had.
   */
  private async refreshTools(live: LiveServer, client: Client, generation: number): Promise<void> {
    if (live.status !== "ready" || live.client !== client) return;
    let tools: McpDiscoveredTool[];
    try {
      tools = await this.listTools(live, client, this.laterTimeoutMs);
    } catch (error) {
      logMcpRawError(live.config.name, undefined, `tools/list after list_changed: ${errorText(error)}`);
      return;
    }
    if (generation !== live.generation || live.stopping || live.client !== client) return;
    live.tools = tools;
    this.onCatalogChanged();
  }

  private async reconnectAfterClose(live: LiveServer, error: Error): Promise<void> {
    if (live.stopping) return;
    const generation = live.generation;
    live.status = "starting";
    live.failures += 1;
    await this.closeQuietly(live.client, live.transport);
    if (generation !== live.generation || live.stopping) return;
    live.client = undefined;
    live.transport = undefined;
    live.tools = [];
    if (live.failures >= this.maxRestarts) {
      const failure = this.failMessage(live, error);
      live.status = "error";
      live.error = failure.summary;
      live.errorDetail = failure.detail;
      this.onCatalogChanged();
      return;
    }
    await delay(this.restartBackoffMs);
    if (generation !== live.generation || live.stopping) return;
    await this.connectLive(live);
  }

  private async openClient(
    live: LiveServer,
    timeoutMs: number,
    generation: number,
  ): Promise<{ client: Client; transport: Transport & { pid?: number | null } } | undefined> {
    const config = live.config;
    const client: Client = new Client(
      { name: "pibot", version: "0.0.0" },
      {
        listChanged: {
          // Not the SDK's own refresh: it reads only the first page.
          tools: { autoRefresh: false, onChanged: () => void this.refreshTools(live, client, generation) },
        },
      },
    );
    let transport: Transport & { pid?: number | null };
    if (config.url !== null) {
      let url: URL;
      try {
        url = new URL(config.url);
      } catch {
        throw new McpConfigError("validation", "MCP URL 无效");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new McpConfigError("validation", "MCP URL 仅支持 http 或 https");
      }
      // A remote server's stored pairs are its request headers (Authorization, an API key).
      const headers = this.getEnv(config.name);
      const requestInit = Object.keys(headers).length === 0 ? {} : { requestInit: { headers } };
      // Owner-configured, so a local MCP server (localhost) stays allowed; redirects may not leave it.
      // An endpoint ending in /sse speaks the older SSE transport, which some hosted servers still use.
      transport = /\/sse\/?$/.test(url.pathname)
        ? new SSEClientTransport(url, { redirectPolicy: "same-origin", ...requestInit })
        : new StreamableHTTPClientTransport(url, { redirectPolicy: "same-origin", ...requestInit });
    } else {
      const command = config.command;
      if (command === null) {
        throw new McpConfigError("validation", "请填写命令或 URL");
      }
      const launch = await this.launchFor?.(config);
      const env = { ...getDefaultEnvironment(), ...this.getEnv(config.name), ...launch?.env };
      const stdio = new StdioClientTransport({
        command,
        args: launch?.args ?? config.args,
        env,
        cwd: this.cwd,
        stderr: "pipe",
      });
      this.captureStderr(live, stdio.stderr);
      transport = stdio;
    }
    // launchFor can yield while the owner disables or replaces this server.
    if (generation !== live.generation || live.stopping) return undefined;
    // Stopping must be able to close a child even before initialize has answered.
    live.client = client;
    live.transport = transport;
    await client.connect(transport, { timeout: timeoutMs });
    return { client, transport };
  }

  private captureStderr(live: LiveServer, stderr: unknown): void {
    if (stderr === null || stderr === undefined) return;
    const stream = stderr as {
      setEncoding?: (enc: string) => void;
      on?: (event: string, listener: (chunk: string | Buffer) => void) => void;
    };
    stream.setEncoding?.("utf8");
    stream.on?.("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const raw of text.split(/\r?\n/)) {
        if (raw === "") continue;
        live.stderrLines.push(raw);
        if (live.stderrLines.length > STDERR_TAIL_LINES) {
          live.stderrLines.splice(0, live.stderrLines.length - STDERR_TAIL_LINES);
        }
      }
    });
  }

  private async stopLive(name: string): Promise<void> {
    const live = this.live.get(name);
    if (live === undefined) return;
    live.stopping = true;
    live.generation += 1;
    // Reject the calls this server still owes an answer for; otherwise each one keeps the tool
    // call open until callTimeoutMs after the server is already stopped.
    this.abortInFlight(name);
    const { client, transport } = live;
    live.client = undefined;
    live.transport = undefined;
    live.tools = [];
    live.status = "stopped";
    live.error = undefined;
    live.errorDetail = undefined;
    live.failures = 0;
    await this.closeQuietly(client, transport);
  }

  private abortInFlight(name: string): void {
    const pending = this.inFlight.get(name);
    if (pending === undefined) return;
    this.inFlight.delete(name);
    for (const controller of pending) controller.abort();
  }

  private async closeQuietly(client: Client | undefined, transport: Transport | undefined): Promise<void> {
    try {
      await client?.close();
    } catch {
      // ignore
    }
    try {
      await transport?.close();
    } catch {
      // ignore
    }
  }

  /** "60 秒" for a real budget, "300 毫秒" when a test or the owner sets a short one. */
  private timeoutText(): string {
    return this.callTimeoutMs >= 1000
      ? `${String(Math.round(this.callTimeoutMs / 1000))} 秒`
      : `${String(this.callTimeoutMs)} 毫秒`;
  }

  /** Call a server's tool directly; server-side callers (browser secure fill) only, never the model. */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    isError?: boolean;
  }> {
    const live = this.live.get(serverName);
    if (live === undefined || live.client === undefined || live.status !== "ready") {
      throw new Error(this.unavailableMessage(serverName, live));
    }
    let result: Awaited<ReturnType<Client["callTool"]>>;
    const stopController = new AbortController();
    const pending = this.inFlight.get(serverName) ?? new Set<AbortController>();
    pending.add(stopController);
    this.inFlight.set(serverName, pending);
    const callSignal =
      signal === undefined ? stopController.signal : AbortSignal.any([signal, stopController.signal]);
    try {
      result = await live.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: this.callTimeoutMs, signal: callSignal },
      );
    } catch (error) {
      const message = errorText(error);
      if (stopController.signal.aborted && signal?.aborted !== true) {
        throw new Error(this.unavailableMessage(serverName, this.live.get(serverName)));
      }
      if (serverName === "browser" && /browser|executable/i.test(message) && /install|not found|missing|exist/i.test(message)) {
        throw new Error(MCP_BROWSER_SETUP_HINT);
      }
      if (isConnectionClosed(message)) {
        logMcpRawError(serverName, toolName, message);
        throw new Error(
          `MCP 服务器 ${serverName} 在 ${toolName} 返回前断开了连接（进程退出或网络中断），不是超时；正在自动重连，可用 mcp_status 看它恢复没有，恢复了再试一次。`,
        );
      }
      if (live.config.url !== null && isNetworkFailure(message)) {
        logMcpRawError(serverName, toolName, message);
        throw new Error(
          `MCP 服务器 ${serverName} 连不上（${mcpErrorSummary(message)}）；${toolName} 没有执行。先别重试同一调用，请主人检查这个服务器。`,
        );
      }
      if (isCallTimeout(message)) {
        logMcpRawError(serverName, toolName, message);
        throw new Error(
          `MCP 服务器 ${serverName} 的 ${toolName} 超过 ${this.timeoutText()}没有返回；先别重试同一调用，换别的办法或问主人。`,
        );
      }
      if (isMalformedToolResult(message)) {
        logMcpRawError(serverName, toolName, message);
        throw new Error(
          `MCP 服务器 ${serverName} 返回了无法解析的结果（${toolName}）；先别重试同一调用，请主人看看这个服务器。`,
        );
      }
      logMcpRawError(serverName, toolName, message);
      throw error;
    } finally {
      pending.delete(stopController);
      // Do not drop a newer set a restart has already installed for the same server.
      if (pending.size === 0 && this.inFlight.get(serverName) === pending) this.inFlight.delete(serverName);
    }
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
    if ("content" in result && Array.isArray(result.content)) {
      for (const block of result.content) {
        if (block.type === "text") {
          content.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
          content.push({ type: "image", data: block.data, mimeType: block.mimeType });
        } else if (block.type === "resource") {
          // A file the server inlined: its text is the answer, an image goes out like a screenshot.
          const resource = block.resource;
          if ("text" in resource) {
            content.push({ type: "text", text: resource.text });
          } else if (resource.mimeType?.startsWith("image/") === true) {
            content.push({ type: "image", data: resource.blob, mimeType: resource.mimeType });
          } else {
            content.push({ type: "text", text: `[二进制文件 ${resource.uri}（${resource.mimeType ?? "未知类型"}），无法显示]` });
          }
        } else if (block.type === "resource_link") {
          content.push({ type: "text", text: `[文件链接] ${block.name}：${block.uri}` });
        } else if (block.type === "audio") {
          content.push({ type: "text", text: "[音频结果，无法显示]" });
        }
      }
    }
    // Structured-only servers put the whole answer there and leave content empty.
    if (content.length === 0 && "structuredContent" in result && result.structuredContent !== undefined) {
      content.push({ type: "text", text: JSON.stringify(result.structuredContent) });
    }
    const isError = "isError" in result && result.isError === true;
    return isError ? { content, isError: true } : { content };
  }

  private toolStatuses(): McpToolServerStatus[] {
    return this.load().map((config) => {
      const live = this.live.get(config.name);
      let state: McpToolServerStatus["state"] = live?.status === "error" ? "failed" : (live?.status ?? "stopped");
      if (state === "starting" && (live?.failures ?? 0) > 0) state = "retrying";
      const error = live?.error;
      const allowed = config.tools;
      const exposed = (live?.tools ?? []).filter(
        (tool) => allowed === undefined || allowed === null || allowed.includes(tool.name),
      );
      return {
        name: config.name,
        state,
        toolCount: live?.tools.length ?? 0,
        exposedCount: exposed.length,
        tools: exposed.map((tool) => tool.name),
        ...(live?.status === "ready" && allowed !== undefined && allowed !== null
          ? { missingTools: allowed.filter((name) => !live.tools.some((tool) => tool.name === name)) }
          : {}),
        ...(error === undefined ? {} : { error }),
      };
    });
  }

  /** Model-facing: name the next move, because only the owner can fix most of these. */
  private unavailableMessage(name: string, live: LiveServer | undefined): string {
    if (live?.status === "error") {
      if (live.errorDetail !== undefined && mcpErrorNeedsAuth(live.errorDetail)) {
        return `MCP 服务器 ${name} 需要认证；需要主人授权或补凭据，模型不能自己授权：别重试同一调用，改用别的工具。`;
      }
      const error = live.error ?? "未知错误";
      return `MCP 服务器 ${name} 启动失败（${error}）；可用 mcp_status 的 action=restart 重启一次，仍失败就请主人检查配置。`;
    }
    if (live?.status === "starting") {
      return live.failures > 0
        ? `MCP 服务器 ${name} 正在重试；稍后再试，别重复调用。`
        : `MCP 服务器 ${name} 正在启动；稍后再试，别重复调用。`;
    }
    return `MCP 服务器 ${name} 已停止；请主人在 设置 → MCP 启用或重启。`;
  }

  private toView(config: StoredMcpServer): McpServerView {
    const live = this.live.get(config.name);
    const envKeys = Object.keys(this.getEnv(config.name)).sort();
    const view: McpServerView = {
      name: config.name,
      command: config.command,
      args: [...config.args],
      envKeys,
      url: config.url,
      enabled: config.enabled,
      trusted: config.trusted,
      status: live?.status ?? (config.enabled ? "stopped" : "stopped"),
      tools: (live?.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        readOnly: tool.readOnly,
      })),
      toolFilter: config.tools === undefined || config.tools === null ? null : [...config.tools],
    };
    if (live?.error !== undefined) view.error = live.error;
    return view;
  }
}

/**
 * The settings page never sees a stored value, so an edit sends only what the owner typed: a new
 * value replaces the stored one, an empty one keeps it, and only a removed key drops it.
 */
function mergedEnv(
  stored: Record<string, string>,
  typed: Record<string, string>,
  removed: readonly string[],
): Record<string, string> {
  const env = { ...stored };
  for (const key of removed) delete env[key];
  for (const [key, value] of Object.entries(typed)) {
    if (value !== "") env[key] = value;
  }
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
