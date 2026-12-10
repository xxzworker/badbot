import { truncateToolOutput } from "../events.js";

export type McpErrorCode = "not_found" | "validation" | "conflict";

export class McpConfigError extends Error {
  readonly code: McpErrorCode;
  readonly fields?: Record<string, string>;

  constructor(code: McpErrorCode, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = "McpConfigError";
    this.code = code;
    if (fields !== undefined) this.fields = fields;
  }
}

/** What the model and the settings page read when a server sends nothing back. */
export const MCP_EMPTY_RESULT = "工具没有返回内容";

/** `truncateToolOutput` cuts with an English mark; MCP results are read inside a Chinese UI. */
const SHARED_TRIM_SUFFIX = "\n…(truncated)";
const MCP_TRIM_SUFFIX = "\n…（已截断）";

export function truncateMcpOutput(text: string): string {
  const cut = truncateToolOutput(text);
  if (cut === text || !cut.endsWith(SHARED_TRIM_SUFFIX)) return cut;
  return `${cut.slice(0, -SHARED_TRIM_SUFFIX.length)}${MCP_TRIM_SUFFIX}`;
}

/** One log line for the raw SDK/OS text the model no longer sees. */
export function logMcpRawError(server: string, tool: string | undefined, raw: string): void {
  const where = tool === undefined ? server : `${server}.${tool}`;
  console.warn(`[pibot] mcp ${where} raw error: ${raw.replace(/\s+/g, " ").trim()}`);
}

/** The SDK validates every tools/call result; a server that sends a wrong shape fails here. */
export function isMalformedToolResult(message: string): boolean {
  return /Invalid tools\/call result|Invalid tool result/i.test(message);
}

/** -32000 is what the MCP client fails a waiting call with when the server's connection closes. */
export function isConnectionClosed(message: string): boolean {
  return /-32000|Connection closed/i.test(message);
}

/** -32001 is the MCP client's request timeout; nothing about the call itself is wrong. */
export function isCallTimeout(message: string): boolean {
  return /-32001|Request timed out/i.test(message);
}

/**
 * The message with the causes under it. fetch says only "fetch failed" and keeps why (ECONNREFUSED,
 * ENOTFOUND) in `cause`, so a summary built from the message alone could never name it.
 */
export function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    const code = (current as { code?: unknown }).code;
    parts.push(typeof code === "string" && !current.message.includes(code) ? `${current.message} (${code})` : current.message);
    current = current.cause;
  }
  return parts.join(": ");
}

/** A request to a remote server that never got an answer: nothing reached the server's tools. */
export function isNetworkFailure(message: string): boolean {
  return /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(message);
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Short Chinese replacement for an SDK or operating-system message. The raw text still reaches the
 * log, so nothing is lost for troubleshooting; the owner and the model get one readable sentence.
 * `context` is the rest of the failure (the child's stderr tail): a `401` often only shows up there.
 */
export function mcpErrorSummary(raw: string, context = ""): string {
  if (CJK_RE.test(raw)) return raw;
  const all = `${raw}\n${context}`;
  if (/ENOENT|command not found|no such file/i.test(all)) return "找不到命令，请检查配置里的命令和路径";
  if (/EACCES|permission denied/i.test(all)) return "没有权限执行这个命令";
  if (/ECONNREFUSED/i.test(all)) return "连接被拒绝，服务器可能没在跑";
  if (/ENOTFOUND|EAI_AGAIN/i.test(all)) return "找不到这个地址，请检查 URL 里的主机名";
  if (/EHOSTUNREACH|ENETUNREACH/i.test(all)) return "网络不通，连不到这个地址";
  if (/401|403|unauthori[sz]ed|authentication|credential|token/i.test(all)) return "需要授权或补充凭据";
  if (/ETIMEDOUT|timed out|timeout/i.test(all)) return "启动或调用超时，服务器没有回应";
  if (isNetworkFailure(all)) return "连不上服务器，请检查地址和网络";
  return "服务器报错，原因已记在日志";
}
