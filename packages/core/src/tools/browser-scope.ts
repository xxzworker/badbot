import type { McpCallHooks, McpToolCall } from "../mcp/tools.js";
import { createTaskGrant, type TaskGrantGate } from "../exec/task-grant.js";
import { normalizeSite } from "./secure-fill.js";

const BROWSER_SERVER = "browser";
/**
 * Playwright MCP puts the current page at the top of each result: `- Page URL: https://…`.
 * Only the first line counts; the page snapshot below it is the site's own text and could fake one.
 */
const PAGE_URL = /^- Page URL: (\S+)/m;
const DETAIL_ARGS_CHARS = 300;

/**
 * Approvals for a browser helper: one card per site for its task, instead of one per click.
 * The site is the page the helper is on, read from the browser's own replies; clicking or typing
 * on another site asks again, and buying, deleting or sending asks every time.
 */
export function createBrowserTaskApproval(options: {
  botId: string;
  task: string;
  gate: TaskGrantGate;
  /** Reads the page again when switching or closing a tab left the current one unknown. */
  call: McpToolCall;
}): Pick<Required<McpCallHooks>, "approve"> & {
  observe: (serverName: string, text: string) => void;
  currentPage: () => string | undefined;
} {
  const grant = createTaskGrant({
    botId: options.botId,
    task: options.task,
    gate: options.gate,
    describePlace: (place) => (place === "" ? "在浏览器里操作" : `在 ${place} 上操作`),
  });
  let pageUrl: string | undefined;
  /** Selecting or closing a tab replies with the tab list only, so the page is unknown until read again. */
  let stale = false;
  const observe = (serverName: string, text: string): void => {
    if (serverName !== BROWSER_SERVER) return;
    const match = PAGE_URL.exec(text);
    if (match?.[1] !== undefined) {
      pageUrl = match[1];
      stale = false;
    } else if (text.includes("No open tabs")) {
      pageUrl = undefined;
      stale = false;
    }
  };
  const refresh = async (): Promise<void> => {
    stale = false;
    pageUrl = undefined;
    const result = await options.call(BROWSER_SERVER, "browser_snapshot", { depth: 1 }).catch(() => undefined);
    for (const block of result?.content ?? []) if (block.type === "text") observe(BROWSER_SERVER, block.text);
  };
  return {
    observe,
    currentPage: () => pageUrl,
    approve: async ({ serverName, toolName, args }, signal) => {
      if (serverName === BROWSER_SERVER && toolName === "browser_tabs") {
        // Opening, listing, switching or closing a tab acts on no page; like navigating, it needs no card.
        if (args["action"] === "select" || args["action"] === "close") stale = true;
        return;
      }
      if (serverName === BROWSER_SERVER && stale) await refresh();
      const element = subjectOf(toolName, args);
      const json = JSON.stringify(args);
      const detail = `${serverName}.${toolName} ${json.length > DETAIL_ARGS_CHARS ? `${json.slice(0, DETAIL_ARGS_CHARS)}…` : json}`;
      if (serverName !== BROWSER_SERVER) {
        await options.gate.ensureAlways(options.botId, detail, "MCP 工具需要确认", signal);
        return;
      }
      const site = pageUrl === undefined ? undefined : normalizeSite(pageUrl);
      await grant.ensure(
        {
          place: site ?? "",
          detail,
          ...(element === "" ? {} : { subject: element }),
          ...(pageUrl === undefined ? {} : { url: pageUrl }),
        },
        signal,
      );
    },
  };
}

/** What the action touches, in the page's own words: the element, or every field of a form. */
function subjectOf(toolName: string, args: Record<string, unknown>): string {
  if (typeof args["element"] === "string") return args["element"];
  if (toolName !== "browser_fill_form" || !Array.isArray(args["fields"])) return "";
  const names: string[] = [];
  for (const field of args["fields"]) {
    if (typeof field !== "object" || field === null) continue;
    const record = field as Record<string, unknown>;
    const name = typeof record["element"] === "string" ? record["element"] : record["name"];
    if (typeof name === "string") names.push(name);
  }
  return names.join("、");
}

type McpResult = Awaited<ReturnType<McpToolCall>>;

function imageOf(result: McpResult): { data: string; mimeType: string } | undefined {
  if (result.isError === true) return undefined;
  for (const block of result.content) {
    if (block.type === "image") return { data: block.data, mimeType: block.mimeType };
  }
  return undefined;
}

/**
 * The page a browser call left, as an image: the call's own screenshot, or a new one. None when no page
 * is open (closed, or never opened), since a screenshot would open the browser again.
 */
export async function browserFrame(
  currentPage: string | undefined,
  result: McpResult,
  call: McpToolCall,
  signal?: AbortSignal,
): Promise<{ data: string; mimeType: string } | undefined> {
  if (currentPage === undefined) return undefined;
  return imageOf(result) ?? imageOf(await call(BROWSER_SERVER, "browser_take_screenshot", { type: "jpeg" }, signal));
}
