import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { McpPreset, McpServerInput, McpServerView } from "@pibot/protocol";
import type { McpHostLike } from "./contracts.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import type { HttpDeps } from "./http-deps.js";

export type RequirePrincipal = (deps: HttpDeps, request: FastifyRequest) => unknown;

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function mcpOf(deps: HttpDeps): McpHostLike {
  if (deps.mcp === undefined) {
    throw new HttpError(503, "unavailable", "MCP 未配置");
  }
  return deps.mcp;
}

function asBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  }
  return body;
}

function stringFields(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const fields: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") fields[key] = entry;
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

export function httpErrorFromMcp(error: unknown): HttpError | undefined {
  if (error instanceof HttpError) return error;
  if (typeof error !== "object" || error === null || !("code" in error) || !("message" in error)) {
    return undefined;
  }
  const code = (error as { code: unknown }).code;
  const message = (error as { message: unknown }).message;
  if (typeof code !== "string" || typeof message !== "string") return undefined;
  const fields = stringFields((error as { fields?: unknown }).fields);
  if (code === "not_found") return new HttpError(404, code, message, fields);
  if (code === "conflict") return new HttpError(409, code, message, fields);
  if (code === "validation") return new HttpError(400, code, message, fields);
  return new HttpError(500, code, message, fields);
}

function rethrowMcp(error: unknown): never {
  const mapped = httpErrorFromMcp(error);
  if (mapped !== undefined) throw mapped;
  throw error;
}

function parseEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new HttpError(400, "validation", "环境变量无效", { env: "环境变量无效" });
  }
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new HttpError(400, "validation", "环境变量无效", { env: "环境变量无效" });
    }
    env[key] = entry;
  }
  return env;
}

function parseArgs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new HttpError(400, "validation", "参数列表无效", { args: "参数列表无效" });
  }
  return value;
}

function parseRemoveEnv(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new HttpError(400, "validation", "环境变量无效", { env: "环境变量无效" });
  }
  return value;
}

function parseTools(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new HttpError(400, "validation", "工具白名单无效", { tools: "工具白名单无效" });
  }
  return [...new Set(value.map((item) => item.trim()).filter((item) => item !== ""))];
}

function parseInput(body: Record<string, unknown>, fallbackName?: string): McpServerInput {
  const name = stringField(body, "name") ?? fallbackName;
  if (name === undefined || !NAME_RE.test(name)) {
    throw new HttpError(400, "validation", "名称需为 1–32 位小写字母、数字或短横线", {
      name: "名称需为 1–32 位小写字母、数字或短横线",
    });
  }
  const enabled = body["enabled"];
  if (typeof enabled !== "boolean") {
    throw new HttpError(400, "validation", "请设置是否启用", { enabled: "请设置是否启用" });
  }
  const input: McpServerInput = { name, enabled };
  const command = stringField(body, "command");
  if (command !== undefined) input.command = command;
  const url = stringField(body, "url");
  if (url !== undefined) input.url = url;
  const args = parseArgs(body["args"]);
  if (args !== undefined) input.args = args;
  const env = parseEnv(body["env"]);
  if (env !== undefined) input.env = env;
  const removeEnv = parseRemoveEnv(body["removeEnv"]);
  if (removeEnv !== undefined) input.removeEnv = removeEnv;
  if (body["trusted"] !== undefined) {
    if (typeof body["trusted"] !== "boolean") {
      throw new HttpError(400, "validation", "trusted 无效", { trusted: "trusted 无效" });
    }
    input.trusted = body["trusted"];
  }
  const tools = parseTools(body["tools"]);
  if (tools !== undefined) input.tools = tools;
  return input;
}

/**
 * Playwright keeps its profile (cookies, logins) in pibot's data dir so it survives restarts.
 * Clicks and typing are not read-only, so the untrusted preset sends them through the approval gate.
 */
/**
 * GitHub's own hosted server (https://github.com/github/github-mcp-server, docs/remote-server.md);
 * the npm @modelcontextprotocol/server-github it replaces is archived. Its tools carry readOnlyHint,
 * so writes still go through the approval card.
 */
export function githubMcpPreset(): McpPreset {
  return {
    id: "github",
    name: "GitHub 代码",
    description: "读仓库、issue 和 PR，改动前会先问你。",
    input: {
      name: "github",
      url: "https://api.githubcopilot.com/mcp/",
      env: { Authorization: "" },
      enabled: true,
      trusted: false,
    },
    setupHint: "在 GitHub Settings → Developer settings 创建个人访问令牌，Authorization 填 Bearer 加空格再加令牌。",
  };
}

/** Verified against https://www.npmjs.com/package/@notionhq/notion-mcp-server (2.6.1). */
export function notionMcpPreset(): McpPreset {
  return {
    id: "notion",
    name: "Notion 知识库",
    description: "搜索、读取和更新 Notion 页面与数据库。",
    input: {
      name: "notion",
      command: "npx",
      args: ["-y", "@notionhq/notion-mcp-server@2.6.1"],
      env: { NOTION_TOKEN: "" },
      enabled: true,
      trusted: false,
    },
    setupHint: "在 Notion 集成页面创建内部集成并复制 NOTION_TOKEN（ntn_ 开头），再把需要的页面共享给它。",
  };
}

/** Verified against https://github.com/korotovsky/slack-mcp-server/releases (1.3.0). */
export function slackMcpPreset(): McpPreset {
  return {
    id: "slack",
    name: "Slack 消息",
    description: "搜索频道、消息、线程和用户信息（只读）。",
    input: {
      name: "slack",
      command: "npx",
      args: ["-y", "slack-mcp-server@1.3.0"],
      env: { SLACK_MCP_XOXP_TOKEN: "" },
      enabled: true,
      trusted: true,
      tools: [
        "conversations_history",
        "conversations_replies",
        "conversations_search_messages",
        "channels_list",
        "usergroups_list",
      ],
    },
    setupHint: "在 Slack 应用的 OAuth & Permissions 页面复制用户令牌，填入 SLACK_MCP_XOXP_TOKEN（xoxp- 开头）。",
  };
}

/** Verified against https://www.npmjs.com/package/@larksuiteoapi/lark-mcp (0.5.1). */
export function feishuMcpPreset(): McpPreset {
  return {
    id: "feishu",
    name: "飞书工作区",
    description: "读取飞书文档、知识库和多维表格，并按确认执行协作操作。",
    input: {
      name: "feishu",
      command: "npx",
      args: ["-y", "@larksuiteoapi/lark-mcp@0.5.1", "mcp", "--mode", "stdio", "--tools", "preset.light"],
      env: { APP_ID: "", APP_SECRET: "" },
      enabled: true,
      trusted: false,
    },
    setupHint: "在飞书开放平台创建应用，填入 APP_ID 和 APP_SECRET；应用需开通文档和多维表格权限。",
  };
}

/** Verified against https://www.npmjs.com/package/@sentry/mcp-server (0.49.0). */
export function sentryMcpPreset(): McpPreset {
  return {
    id: "sentry",
    name: "Sentry 监控",
    description: "查看 Sentry 项目、issue、事件和 trace（只读）。",
    input: {
      name: "sentry",
      command: "npx",
      args: ["-y", "@sentry/mcp-server@0.49.0", "--skills", "inspect"],
      env: { SENTRY_AUTH_TOKEN: "", SENTRY_HOST: "" },
      enabled: true,
      trusted: true,
      tools: [
        "find_organizations",
        "find_projects",
        "find_teams",
        "get_issue_details",
        "get_issue_activity",
        "get_issue_breadcrumbs",
        "get_issue_tag_values",
        "get_trace_details",
        "search_errors",
        "search_events",
        "search_issues",
        "search_logs",
        "search_metrics",
        "search_traces",
      ],
    },
    setupHint: "在 Sentry User Settings → Auth Tokens 创建令牌并填入 SENTRY_AUTH_TOKEN（sntry 开头）；自建 Sentry 还需设置 SENTRY_HOST。",
  };
}

/** Verified against https://www.npmjs.com/package/@upstash/context7-mcp (4.5.1). */
export function context7McpPreset(): McpPreset {
  return {
    id: "context7",
    name: "Context7 文档",
    description: "查找指定库并读取匹配版本的最新文档和示例。",
    input: {
      name: "context7",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp@4.5.1"],
      env: { CONTEXT7_API_KEY: "" },
      enabled: true,
      trusted: true,
      tools: ["resolve-library-id", "query-docs"],
    },
    setupHint: "在 context7.com/dashboard 创建 API key，填入 CONTEXT7_API_KEY；不填写也可使用较低的匿名额度。",
  };
}

export function mcpPresets(dataDir: string): McpPreset[] {
  return [
    browserMcpPreset(dataDir),
    githubMcpPreset(),
    notionMcpPreset(),
    slackMcpPreset(),
    feishuMcpPreset(),
    sentryMcpPreset(),
    context7McpPreset(),
  ];
}

/** The browser helper's whitelist. Never `browser_run_code_unsafe` or `browser_evaluate`: both run arbitrary code. */
export const BROWSER_TOOLS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_find",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_press_key",
  "browser_select_option",
  "browser_wait_for",
  "browser_tabs",
  "browser_take_screenshot",
  "browser_close",
] as const;

/** The whitelist the browser preset shipped with before browser_find, browser_fill_form and browser_tabs. */
const FIRST_BROWSER_TOOLS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_select_option",
  "browser_wait_for",
  "browser_take_screenshot",
  "browser_close",
];

/**
 * A browser server still on the first preset whitelist gets the newer tools. A list the owner edited
 * is theirs and stays as it is.
 */
export function upgradeBrowserWhitelist<T extends { args: string[]; tools?: string[] | null }>(servers: T[]): T[] {
  return servers.map((server) => {
    const playwright = server.args.some((arg) => arg.startsWith("@playwright/mcp"));
    const tools = server.tools ?? [];
    const untouched = tools.length === FIRST_BROWSER_TOOLS.length && FIRST_BROWSER_TOOLS.every((tool) => tools.includes(tool));
    return playwright && untouched ? { ...server, tools: [...BROWSER_TOOLS] } : server;
  });
}

export function browserMcpPreset(dataDir: string): McpPreset {
  const profileDir = join(dataDir, "browser-profile");
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  return {
    id: "browser",
    name: "浏览器",
    description: "打开网页、点击和填写，登录状态会一直保留。",
    input: {
      name: "browser",
      command: "npx",
      // Cloud metadata endpoints hand out the server's credentials; Playwright calls this list
      // "not a security boundary" (redirects bypass it), so it is a cheap extra layer only.
      args: [
        "-y",
        "@playwright/mcp@0.0.83",
        "--headless",
        "--user-data-dir",
        profileDir,
        "--browser",
        "chromium",
        "--blocked-origins",
        "http://169.254.169.254;http://metadata.google.internal;http://100.100.100.200;http://[fd00:ec2::254]",
      ],
      enabled: true,
      trusted: false,
      tools: [...BROWSER_TOOLS],
    },
    setupHint:
      "如果提示浏览器未安装，请执行 npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium；Docker 请使用 --build-arg WITH_BROWSER=1 构建。",
  };
}

/**
 * GET/POST /mcp/servers, PUT/DELETE /mcp/servers/:name, POST /mcp/servers/:name/restart.
 */
export function registerMcpRoutes(
  api: FastifyInstance,
  deps: HttpDeps,
  requirePrincipal: RequirePrincipal,
): void {
  api.get("/mcp/servers", async (request) => {
    requirePrincipal(deps, request);
    const result: { servers: McpServerView[] } = { servers: mcpOf(deps).list() };
    return result;
  });

  api.get("/mcp/presets", async (request) => {
    requirePrincipal(deps, request);
    return {
      presets: mcpPresets(deps.dataDir),
    };
  });

  api.post("/mcp/servers", async (request, reply) => {
    requirePrincipal(deps, request);
    try {
      const created = await mcpOf(deps).create(parseInput(asBody(request.body)));
      return reply.code(201).send(created);
    } catch (error) {
      rethrowMcp(error);
    }
  });

  api.put("/mcp/servers/:name", async (request) => {
    requirePrincipal(deps, request);
    const name = (request.params as { name: string }).name;
    try {
      return await mcpOf(deps).update(name, parseInput(asBody(request.body), name));
    } catch (error) {
      rethrowMcp(error);
    }
  });

  api.delete("/mcp/servers/:name", async (request, reply) => {
    requirePrincipal(deps, request);
    const name = (request.params as { name: string }).name;
    try {
      await mcpOf(deps).delete(name);
      return reply.code(204).send();
    } catch (error) {
      rethrowMcp(error);
    }
  });

  api.post("/mcp/servers/:name/restart", async (request) => {
    requirePrincipal(deps, request);
    const name = (request.params as { name: string }).name;
    try {
      return await mcpOf(deps).restart(name);
    } catch (error) {
      rethrowMcp(error);
    }
  });
}
