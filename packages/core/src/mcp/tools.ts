import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Attachment, McpServerView } from "@pibot/protocol";
import { Type, type TSchema } from "typebox";
import { textToolResult } from "../tools/result.js";
import { fenceUntrusted } from "../untrusted.js";
import { throwIfAborted } from "../abort.js";
import { MCP_EMPTY_RESULT, truncateMcpOutput } from "./errors.js";
import { uniqueMcpToolName } from "./names.js";

export interface McpDiscoveredTool {
  serverName: string;
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: unknown;
}

export interface McpApprovalGate {
  ensureAlways(botId: string, command: string, reason: string, signal?: AbortSignal): Promise<void>;
}

/** Per-session hooks: a browser helper approves per task and site, and reads the page it is on. */
export interface McpCallHooks {
  /** Runs immediately before every actual call, including trusted servers. */
  before?: (call: { serverName: string; toolName: string; args: Record<string, unknown>; readOnly: boolean }, signal?: AbortSignal) => Promise<void>;
  /** Replaces the per-call card for a mutating tool of an untrusted server. */
  approve?: (call: { serverName: string; toolName: string; args: Record<string, unknown> }, signal?: AbortSignal) => Promise<void>;
  /** Sees each result's text (after redaction), e.g. to follow the page URL. */
  observe?: (serverName: string, text: string, toolName: string) => void;
  /** Runs once a call has returned and been observed, before the model sees it: e.g. to keep a frame of the page. */
  settled?: (serverName: string, result: Awaited<ReturnType<McpToolCall>>, signal?: AbortSignal) => Promise<void>;
}

export interface McpToolCall {
  (
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    isError?: boolean;
  }>;
}

export interface McpToolServerStatus {
  name: string;
  state: "stopped" | "starting" | "retrying" | "ready" | "failed";
  error?: string;
  /** Tools the server reports, and how many of them the owner's whitelist exposes. */
  toolCount?: number;
  exposedCount?: number;
  /** Whitelisted names the running server does not have (renamed in an update). */
  missingTools?: string[];
  /** Names the model can call; printed only for the single-server detail. */
  tools?: string[];
}

const MAX_MCP_IMAGE_BYTES = 10 * 1024 * 1024;
const BROWSER_INSTALL_HINT =
  "浏览器未安装。请执行 npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium；Docker 请使用 --build-arg WITH_BROWSER=1 构建镜像。";

function imageBytes(block: { data: string; mimeType: string }): Uint8Array | undefined {
  try {
    const bytes = Buffer.from(block.data, "base64");
    return bytes.byteLength <= MAX_MCP_IMAGE_BYTES ? new Uint8Array(bytes) : undefined;
  } catch {
    return undefined;
  }
}

function extensionForMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(";", 1)[0] ?? "";
  if (normalized === "image/jpeg") return ".jpg";
  if (normalized === "image/png") return ".png";
  if (normalized === "image/webp") return ".webp";
  if (normalized === "image/gif") return ".gif";
  if (normalized === "image/svg+xml") return ".svg";
  const subtype = normalized.startsWith("image/") ? normalized.slice("image/".length) : "bin";
  return `.${subtype.replace(/[^a-z0-9]+/g, "") || "bin"}`;
}

/** MCP servers ship whatever description they like; a deferred tool's text is declared once loaded, so bound it. */
export const MCP_DESCRIPTION_MAX_CHARS = 600;
const TRIM_MARK = "…（已截断）";
/** Below this share of the budget a cut sentence is worth more than a clean one. */
const MIN_TRIM_SHARE = 0.6;

/**
 * Cut at a sentence end, else a word end, and say it was cut: a description that just stops reads as
 * complete and hides that the server documented more (for example which of two fields to use).
 */
function clipDescription(text: string): string {
  if (text.length <= MCP_DESCRIPTION_MAX_CHARS) return text;
  const head = text.slice(0, MCP_DESCRIPTION_MAX_CHARS - TRIM_MARK.length);
  const floor = Math.floor(head.length * MIN_TRIM_SHARE);
  let cut = -1;
  for (const mark of ["。", "！", "？", "\n", ". ", "! ", "? "]) {
    const at = head.lastIndexOf(mark);
    if (at >= floor) cut = Math.max(cut, at + mark.trimEnd().length);
  }
  if (cut < 0) cut = head.lastIndexOf(" ");
  if (cut < floor) cut = head.length;
  return `${head.slice(0, cut).trimEnd()}${TRIM_MARK}`;
}

function mcpDescription(serverName: string, toolName: string, description: string): string {
  const text = description.trim();
  if (text === "") return `MCP ${serverName}.${toolName}`;
  return clipDescription(text);
}

/**
 * Auth failures are the one MCP error the model must not retry: only the owner can grant access or
 * supply credentials, so the answer says who fixes it and what to do instead.
 */
export function mcpErrorNeedsAuth(error: string): boolean {
  return /\b(?:401|403)\b|unauthori[sz]ed|authentication|authorization|auth(?:entication)? required|login|credential|token|认证|授权|登录|凭据|密钥/i.test(
    error,
  );
}

const MCP_AUTH_ACTION = "需要主人授权或补凭据，模型不能自己授权：别重试同一调用，改用别的工具";

const MCP_TITLE_DESCRIPTION =
  "一句人话说明这一步在做什么，会显示给用户；不要写工具名、参数名或 JSON";

const MCP_TITLE_PROPERTY = { type: "string", description: MCP_TITLE_DESCRIPTION };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withOptionalMcpTitle(inputSchema: unknown): { schema: TSchema; stripTitle: boolean } {
  if (!isPlainObject(inputSchema)) {
    return {
      schema: Type.Object({
        title: Type.Optional(Type.String({ description: MCP_TITLE_DESCRIPTION })),
      }),
      stripTitle: true,
    };
  }
  if (inputSchema.$ref !== undefined) {
    return { schema: Type.Unsafe(inputSchema as TSchema), stripTitle: false };
  }
  const schemaType = inputSchema.type;
  if (schemaType !== undefined && schemaType !== "object") {
    return { schema: Type.Unsafe(inputSchema as TSchema), stripTitle: false };
  }
  const composed =
    inputSchema.oneOf !== undefined ||
    inputSchema.anyOf !== undefined ||
    inputSchema.allOf !== undefined;
  // Root composition without type:object has no properties bag we can extend.
  if (composed && schemaType !== "object") {
    return { schema: Type.Unsafe(inputSchema as TSchema), stripTitle: false };
  }
  const properties = inputSchema.properties;
  if (isPlainObject(properties) && Object.prototype.hasOwnProperty.call(properties, "title")) {
    return { schema: Type.Unsafe(inputSchema as TSchema), stripTitle: false };
  }
  return {
    schema: Type.Unsafe({
      ...inputSchema,
      type: "object",
      properties: {
        ...(isPlainObject(properties) ? properties : {}),
        title: MCP_TITLE_PROPERTY,
      },
    } as TSchema),
    stripTitle: true,
  };
}

function withoutTitle(args: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(args, "title")) return args;
  const { title: _title, ...rest } = args;
  return rest;
}

function asArgs(params: unknown): Record<string, unknown> {
  if (typeof params === "object" && params !== null && !Array.isArray(params)) {
    return params as Record<string, unknown>;
  }
  return {};
}

function clipJson(value: unknown, max = 200): string {
  try {
    const raw = JSON.stringify(value) ?? "";
    return raw.length <= max ? raw : `${raw.slice(0, max - 1)}…`;
  } catch {
    return "";
  }
}

/** MCP schemas stay behind tool_search; 0 = always deferred. */
export const MCP_DIRECT_TOOL_LIMIT = 0;

const mcpStatusSchema = Type.Object({
  action: Type.Union([Type.Literal("status"), Type.Literal("restart")]),
  name: Type.Optional(Type.String({ description: "MCP 服务器名称；restart 必填，status 填了只看这一个并列出它的工具" })),
});

function toolCountText(status: McpToolServerStatus): string {
  if (status.state !== "ready") return "";
  const total = status.toolCount ?? 0;
  const exposed = status.exposedCount ?? total;
  const missing = status.missingTools !== undefined && status.missingTools.length > 0
    ? `；白名单里的 ${status.missingTools.join("、")} 这个版本没有，相关操作做不了，请主人在 设置 → MCP 更新白名单`
    : "";
  if (total === 0) return "，没有工具";
  if (exposed === 0) return `，${String(total)} 个工具都没开放${missing}`;
  if (exposed < total) return `，${String(exposed)}/${String(total)} 个工具可用${missing}`;
  return `，${String(exposed)} 个工具${missing}`;
}

/** Every state ends in what the model can do next; retrying a call the state already rules out is the failure to prevent. */
function nextStepText(status: McpToolServerStatus): string {
  const error = status.error === undefined ? "" : `（${status.error}）`;
  switch (status.state) {
    case "ready":
      return status.exposedCount === 0 ? "；换别的工具" : "";
    case "starting":
    case "retrying":
      return "；正在启动，稍后再试，别重复调用";
    case "stopped":
      return "；已停止，请主人在 设置 → MCP 启用或重启";
    case "failed":
      return mcpErrorNeedsAuth(status.error ?? "")
        ? `；${MCP_AUTH_ACTION}`
        : `${error}；可用 action=restart 重启一次，仍失败就请主人检查配置`;
  }
}

function mcpStatusText(statuses: readonly McpToolServerStatus[], only?: string): string {
  const shown = only === undefined ? statuses : statuses.filter((status) => status.name === only);
  if (shown.length === 0) {
    return only === undefined
      ? "没有配置 MCP 服务器。"
      : `没有名为 ${only} 的 MCP 服务器；不带 name 可以看全部。`;
  }
  const lines = shown.map((status) => {
    const toolNames = only === undefined ? "" : `\n  工具：${(status.tools ?? []).join("、") || "无"}`;
    return `- ${status.name}：${status.state}${toolCountText(status)}${nextStepText(status)}${toolNames}`;
  });
  if (only !== undefined) return lines.join("\n");
  return [`${String(shown.length)} 个 MCP 服务器（含停用和启动失败的）：`, ...lines].join("\n");
}

export function createMcpStatusTool(options: {
  botId: string;
  approvalGate: McpApprovalGate;
  getStatuses: () => readonly McpToolServerStatus[];
  restart: (name: string) => Promise<McpServerView>;
}): ToolDefinition {
  return defineTool({
    name: "mcp_status",
    label: "MCP 状态",
    description:
      "查看 MCP 服务器状态、工具数和下一步；工具不在目录里或调用报错时先看这里。name 只看一个并列出它的工具，restart 会请主人确认。",
    parameters: mcpStatusSchema,
    async execute(_toolCallId, params, signal) {
      throwIfAborted(signal);
      const name = params.name?.trim() ?? "";
      if (params.action === "restart") {
        if (name === "") throw new Error("restart 需要指定 MCP 服务器 name");
        await options.approvalGate.ensureAlways(
          options.botId,
          `mcp.restart ${name}`,
          "重启 MCP 服务器需要确认",
          signal,
        );
        await options.restart(name);
        return textToolResult(`已请求重启 MCP 服务器 ${name}。\n${mcpStatusText(options.getStatuses())}`);
      }
      return textToolResult(mcpStatusText(options.getStatuses(), name === "" ? undefined : name));
    },
  });
}

export function createMcpToolDefinitions(options: {
  botId: string;
  tools: readonly McpDiscoveredTool[];
  trustedServers: ReadonlySet<string>;
  approvalGate: McpApprovalGate;
  call: McpToolCall;
  writeMedia?: (fileName: string, bytes: Uint8Array, mimeType: string) => Attachment;
  /** Applied to server text before truncation, so a masked value is never cut in half. */
  redact?: (text: string) => string;
} & McpCallHooks): ToolDefinition[] {
  const taken = new Set<string>();
  const definitions: ToolDefinition[] = [];
  const deferred = options.tools.length > MCP_DIRECT_TOOL_LIMIT;
  for (const tool of options.tools) {
    const name = uniqueMcpToolName(tool.serverName, tool.name, taken);
    taken.add(name);
    const readOnly = tool.readOnly;
    const trusted = options.trustedServers.has(tool.serverName);
    const serverName = tool.serverName;
    const toolName = tool.name;
    const titled = withOptionalMcpTitle(tool.inputSchema);
    definitions.push(
      defineTool({
        name,
        label: `${serverName}.${toolName}`,
        description: mcpDescription(serverName, toolName, tool.description),
        parameters: titled.schema,
        ...(deferred ? { exposure: "deferred" as const, namespace: { name: `mcp__${serverName}`, description: `MCP ${serverName}` } } : {}),
        async execute(_toolCallId, params, signal) {
          throwIfAborted(signal);
          const raw = asArgs(params);
          const args = titled.stripTitle ? withoutTitle(raw) : raw;
          if (!readOnly && !trusted && options.approve !== undefined) {
            await options.approve({ serverName, toolName, args }, signal);
          } else if (!readOnly && !trusted) {
            await options.approvalGate.ensureAlways(
              options.botId,
              `${serverName}.${toolName} ${clipJson(args)}`,
              "MCP 工具需要确认",
              signal,
            );
          }
          await options.before?.({ serverName, toolName, args, readOnly }, signal);
          const result = await options.call(serverName, toolName, args, signal);
          const textParts: string[] = [];
          let firstAttachment: Attachment | undefined;
          let imageCount = 0;
          for (const block of result.content) {
            if (block.type === "text") {
              const text = truncateMcpOutput(options.redact === undefined ? block.text : options.redact(block.text));
              options.observe?.(serverName, text, toolName);
              textParts.push(text);
            } else {
              imageCount += 1;
              const bytes = imageBytes(block);
              if (bytes === undefined) {
                textParts.push("[截图过大或格式无效，未能发送]");
                continue;
              }
              if (options.writeMedia === undefined) {
                textParts.push("[截图已生成，但媒体存储未配置]");
                continue;
              }
              const attachment = options.writeMedia(
                `${Date.now()}-${Math.random().toString(36).slice(2)}${extensionForMime(block.mimeType)}`,
                bytes,
                block.mimeType,
              );
              if (firstAttachment === undefined) {
                firstAttachment = attachment;
                textParts.push(`[截图已发给主人：${attachment.url}]`);
              }
            }
          }
          if (imageCount > 1) textParts.push(`（另有 ${imageCount - 1} 张截图）`);
          // A hook that fails costs the owner a frame, never the model its result.
          await options.settled?.(serverName, result, signal).catch(() => undefined);
          let combined = textParts.join("\n");
          if (
            result.isError === true &&
            /browser|chromium|executable/i.test(combined) &&
            /not installed|expected executable|install-browser|not found|missing/i.test(combined)
          ) {
            combined = BROWSER_INSTALL_HINT;
          }
          const text = truncateMcpOutput(combined);
          let output = text;
          if (text === "") output = MCP_EMPTY_RESULT;
          else if (combined !== BROWSER_INSTALL_HINT) output = fenceUntrusted(`mcp:${serverName}`, text);
          // The hint stays outside the fence: it is pibot's own words, the server's text stays untrusted.
          if (result.isError === true && text !== "" && combined !== BROWSER_INSTALL_HINT && mcpErrorNeedsAuth(text)) {
            output = `${MCP_AUTH_ACTION}\n${output}`;
          }
          return textToolResult(output, {
            ...(firstAttachment !== undefined ? { attachment: firstAttachment } : {}),
          });
        },
      }),
    );
  }
  return definitions;
}
