import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { McpApprovalGate, McpToolCall } from "../mcp/tools.js";
import { isAbortError, throwIfAborted, userAbortError } from "../abort.js";
import { textToolResult } from "./result.js";

/**
 * browser_secure_fill: the browser child fills an owner-provided secret into a page field.
 * The model names the secret key; the server looks the value up and types it through the
 * browser MCP. The value never appears in tool args, results, approvals or events, and the
 * child's other browser tools see it replaced by a mask (page snapshots echo input values).
 */
export const BROWSER_SECURE_FILL_TOOL_NAME = "browser_secure_fill";
export const SECURE_FILL_MASK = "••••••";
export const SECURE_FILL_MAX_FIELDS = 5;
/** Retry limit: after this many refusals in a row for one key, stop trying it. */
export const SECURE_FILL_MAX_REFUSALS = 3;
const BROWSER_SERVER = "browser";
const URL_MARK = "pibot-url:";
/** Shorter values would mask ordinary text all over a snapshot. */
const TYPED_PASSWORD_MIN_LENGTH = 4;
/** The page's password fields, in the main document and same-origin frames. */
const PASSWORD_VALUES_FUNCTION = `() => {
  const values = [];
  const visit = (doc) => {
    for (const el of doc.querySelectorAll("input[type=password]")) if (el.value) values.push(el.value);
    for (const frame of doc.querySelectorAll("iframe, frame")) {
      try { if (frame.contentDocument) visit(frame.contentDocument); } catch {}
    }
  };
  visit(document);
  return values;
}`;

/** A secret the owner typed into a request_secret card, bound to one site. */
export interface SiteSecret {
  value: string;
  site: string | undefined;
}

export interface BrowserSecureFillDeps {
  botId: string;
  /** Owner-provided secrets only; provider keys and env vars must not resolve here. */
  getSecret: (key: string) => SiteSecret | undefined;
  /** Raw browser MCP call (server-side, never shown to the model). */
  call: McpToolCall;
  /** Before touching the page: waits while the owner holds the browser, throws if they had it since. */
  before?: (signal?: AbortSignal) => Promise<void>;
  approvalGate: McpApprovalGate;
}

export interface BrowserSecureFill {
  tool: ToolDefinition;
  /** Mask every secret this child has looked up; apply to browser output before it is shown. */
  redact: (text: string) => string;
  /**
   * Adds what is now in the page's password fields to the masked values: the owner may have typed a
   * password over the screen, and page snapshots echo input values. Never throws unless aborted.
   */
  rememberPasswordFields: (signal?: AbortSignal) => Promise<void>;
}

/** `https://www.GitHub.com/login` / `github.com` → `github.com`; undefined if not a host name. */
export function normalizeSite(raw: string): string | undefined {
  const text = raw.trim().toLowerCase();
  if (text === "") return undefined;
  try {
    const host = new URL(text.includes("://") ? text : `https://${text}`).hostname.replace(/^www\./, "");
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || host === "localhost" ? host : undefined;
  } catch {
    return undefined;
  }
}

function siteAllows(site: string, pageUrl: string): boolean {
  try {
    const url = new URL(pageUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return host === site || host.endsWith(`.${site}`);
  } catch {
    return false;
  }
}

const fillSchema = Type.Object({
  fills: Type.Array(
    Type.Object({
      target: Type.String({ description: "页面快照里的 ref 原样，如 f1e37；不知道 ref 才用唯一的 CSS 选择器" }),
      secret: Type.String({ description: "任务里给出的密钥名" }),
    }),
    { minItems: 1, maxItems: SECURE_FILL_MAX_FIELDS },
  ),
});

export function createBrowserSecureFill(deps: BrowserSecureFillDeps): BrowserSecureFill {
  const seen = new Set<string>();
  const refusals = new Map<string, number>();

  const redact = (text: string): string => {
    let out = text;
    for (const value of seen) {
      for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) {
        out = out.split(form).join(SECURE_FILL_MASK);
      }
    }
    return out;
  };

  /** URL of the document holding the target, so a login iframe on another site is caught. */
  const targetUrl = async (target: string, signal?: AbortSignal): Promise<string | undefined> => {
    const result = await deps.call(
      BROWSER_SERVER,
      "browser_evaluate",
      {
        target,
        element: "密钥输入框",
        function: `(el) => ${JSON.stringify(URL_MARK)} + el.ownerDocument.location.href`,
      },
      signal,
    );
    if (result.isError === true) return undefined;
    for (const block of result.content) {
      if (block.type !== "text") continue;
      const match = new RegExp(`${URL_MARK}([^"\\s]+)`).exec(block.text);
      if (match?.[1] !== undefined) return match[1];
    }
    return undefined;
  };

  /** One fill: `refused` counts toward the per-key retry limit, `failed` does not. */
  const fillOne = async (target: string, key: string, signal?: AbortSignal): Promise<{ text: string; refused: boolean }> => {
    if (target === "" || key === "") return { text: "拒绝：target 和 secret 不能为空", refused: true };
    const secret = deps.getSecret(key);
    if (secret === undefined) return { text: "拒绝：没有这个密钥，请停下并报告当前网址", refused: true };
    seen.add(secret.value);
    if (secret.site === undefined) {
      return { text: "拒绝：该密钥没有绑定网站，需要主助手用 request_secret 带 site 重新请求", refused: true };
    }
    let url: string | undefined;
    try {
      url = await targetUrl(target, signal);
    } catch (error) {
      // A stopped turn is not a page problem: let it end the tool call instead of the loop.
      if (isAbortError(error) || signal?.aborted === true) throw userAbortError();
      url = undefined;
    }
    if (url === undefined) return { text: "拒绝：找不到这个输入框，请重新查看页面快照", refused: true };
    if (!siteAllows(secret.site, url)) return { text: `拒绝：该密钥只能用于 ${secret.site}`, refused: true };
    try {
      await deps.approvalGate.ensureAlways(
        deps.botId,
        `在 ${new URL(url).hostname} 填入密钥 ${key}`,
        "浏览器填写密钥需要确认",
        signal,
      );
    } catch (error) {
      if (isAbortError(error) || signal?.aborted === true) throw userAbortError();
      return { text: `拒绝：${error instanceof Error ? error.message : String(error)}`, refused: true };
    }
    // The owner may have taken the browser while the approval card was open.
    await deps.before?.(signal);
    try {
      // The owner may hold the approval card while the page navigates or switches tabs.
      const currentUrl = await targetUrl(target, signal);
      if (currentUrl === undefined || !siteAllows(secret.site, currentUrl)) {
        return { text: "拒绝：页面已变化，请重新查看页面快照并确认密钥绑定的网站", refused: true };
      }
      const typed = await deps.call(
        BROWSER_SERVER,
        "browser_type",
        {
          target,
          element: "密钥输入框",
          text: secret.value,
        },
        signal,
      );
      // The browser's own reply echoes the typed code; never pass it on.
      return typed.isError === true
        ? { text: "失败：没能填进去，请重新查看页面快照", refused: false }
        : { text: "已填写", refused: false };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted === true) throw userAbortError();
      return { text: "失败：浏览器没有响应", refused: false };
    }
  };

  const tool = defineTool({
    name: BROWSER_SECURE_FILL_TOOL_NAME,
    label: "填写密钥",
    description:
      "把主人提供的密钥（账号、密码等）填进网页输入框。你看不到密钥内容，只返回每项是否填好。" +
      "target 用页面快照里的 ref 原样（如 f1e37），不写标签名或可见文字；卡号、安全码在嵌入框里，用快照里 f 开头的 ref，CSS 选择器常命中外层或隐藏的副本。" +
      "secret 是任务里给出的密钥名。要提交就等这次返回之后单独调用。同一个密钥连续被拒 3 次就不要再试。",
    parameters: fillSchema,
    async execute(_toolCallId, params, signal) {
      throwIfAborted(signal);
      await deps.before?.(signal);
      const lines: string[] = [];
      for (const fill of params.fills.slice(0, SECURE_FILL_MAX_FIELDS)) {
        throwIfAborted(signal);
        const target = fill.target.trim();
        const key = fill.secret.trim();
        const blocked = refusals.get(key) ?? 0;
        if (blocked >= SECURE_FILL_MAX_REFUSALS) {
          lines.push(`${target}（${key}）：拒绝：这个密钥连续被拒 ${String(SECURE_FILL_MAX_REFUSALS)} 次，不要再试，报告当前网址和屏幕上的情况`);
          continue;
        }
        const result = await fillOne(target, key, signal);
        if (result.refused) {
          const count = blocked + 1;
          refusals.set(key, count);
          const stop = count >= SECURE_FILL_MAX_REFUSALS ? "；已连续被拒 3 次，不要再试" : "";
          lines.push(`${target}（${key}）：${result.text}${stop}`);
          continue;
        }
        refusals.delete(key);
        lines.push(`${target}（${key}）：${result.text}`);
      }
      return textToolResult(lines.join("\n"));
    },
  });

  const rememberPasswordFields = async (signal?: AbortSignal): Promise<void> => {
    try {
      const result = await deps.call(BROWSER_SERVER, "browser_evaluate", { function: PASSWORD_VALUES_FUNCTION }, signal);
      if (result.isError === true) return;
      for (const block of result.content) {
        if (block.type !== "text") continue;
        // Playwright MCP prints the returned value as JSON under "### Result".
        const json = /### Result\n([\s\S]*?)(?:\n###|$)/.exec(block.text)?.[1];
        const values: unknown = json === undefined ? undefined : JSON.parse(json);
        if (!Array.isArray(values)) continue;
        for (const value of values) {
          if (typeof value === "string" && value.length >= TYPED_PASSWORD_MIN_LENGTH) seen.add(value);
        }
      }
    } catch (error) {
      if (signal?.aborted === true) throw error;
    }
  };

  return { tool, redact, rememberPasswordFields };
}
