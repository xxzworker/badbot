import type { McpToolCall } from "../mcp/tools.js";

const BROWSER_SERVER = "browser";
/** One line of Playwright MCP's tab list: `- 1: (current) [title](url)`; the url is the last parenthesis. */
const TAB_LINE = /^- \d+:(?: \(current\))? \[.*\]\((\S*)\)(?: \[crashed\])?$/;
const PAGE_LINE = /^- Page URL: (\S+)$/;

interface Tab {
  url: string;
  /** This task opened it or moved it to another page. */
  mine: boolean;
}

/**
 * The tabs one browser task leaves behind, so it can close them when it ends and the next task
 * (maybe another bot's helper) does not find its pages.
 *
 * Playwright MCP names a tab by its index only. It keeps tabs in creation order: a new page, from
 * `browser_tabs new`, from navigating with no tab open, or a popup, is appended at the end, and a
 * closed one is spliced out (Context._onPageCreated / _onPageClosed in 0.0.83). So this mirrors the
 * list and matches each list it sees against the last one in order, by URL:
 * - a tab that was open when the task started is not the task's, unless the task navigates it away
 *   (a blank tab holds no one's work, so it counts as the task's);
 * - a tab that appears while the task acts is the task's;
 * - a tab that appears while the owner holds the browser (hand-over) is the owner's, and the owner
 *   moving one of the task's tabs keeps it the task's.
 * The browser role runs one helper at a time server-wide, so no other task changes tabs meanwhile.
 * A close and a navigation between two lists, or two tabs on one URL, can be told apart only by
 * position; either way the page left open was already open before.
 */
export function createBrowserTabLedger(options: { call: McpToolCall }): {
  /** Reads the tabs open before the task does anything. */
  begin: () => Promise<void>;
  observe: (serverName: string, text: string, toolName: string) => void;
  /** Lists the tabs again; `owner` while the owner holds the browser. */
  sync: (by: "task" | "owner") => Promise<void>;
  /** Closes the task's tabs, newest first so the indices of the rest stay put. */
  closeOwn: () => Promise<void>;
} {
  /** Unknown until begin() read the list: then nothing is closed, since nothing can be placed. */
  let known: Tab[] | undefined;
  const list = async (): Promise<string[] | undefined> => {
    const result = await options.call(BROWSER_SERVER, "browser_tabs", { action: "list" }).catch(() => undefined);
    if (result === undefined || result.isError === true) return undefined;
    const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    return tabsOf(text, "browser_tabs");
  };
  const sync = async (by: "task" | "owner"): Promise<boolean> => {
    if (known === undefined) return false;
    const seen = await list();
    if (seen === undefined) return false;
    known = reconcile(known, seen, by);
    return true;
  };
  return {
    begin: async () => {
      known = (await list())?.map((url) => ({ url, mine: url === "about:blank" }));
    },
    observe: (serverName, text, toolName) => {
      if (serverName !== BROWSER_SERVER || known === undefined) return;
      const seen = tabsOf(text, toolName);
      if (seen !== undefined) known = reconcile(known, seen, "task");
    },
    sync: async (by) => {
      await sync(by);
    },
    closeOwn: async () => {
      if (!(await sync("task")) || known === undefined) return;
      for (let index = known.length - 1; index >= 0; index--) {
        if (known[index]?.mine !== true) continue;
        await options.call(BROWSER_SERVER, "browser_tabs", { action: "close", index }).catch(() => undefined);
      }
      known = undefined;
    },
  };
}

/** Matches a new list against the last one: a known tab missing from it closed; extra ones are new. */
function reconcile(known: readonly Tab[], seen: readonly string[], by: "task" | "owner"): Tab[] {
  const next: Tab[] = [];
  let i = 0;
  for (let j = 0; j < seen.length; j++) {
    const url = seen[j] ?? "";
    while (i < known.length && known[i]?.url !== url && known.length - i > seen.length - j) i++;
    const tab = known[i];
    if (tab === undefined) {
      next.push({ url, mine: by === "task" });
      continue;
    }
    i++;
    next.push({ url, mine: tab.mine || (by === "task" && tab.url !== url) });
  }
  return next;
}

/**
 * The tab URLs in a Playwright MCP reply, or undefined when it shows none. The list is its own
 * `Open tabs` section (left out when exactly one tab is open, then the `Page` section is that tab),
 * or the result of `browser_tabs` / `browser_close`; other results are the site's own text.
 */
function tabsOf(text: string, toolName: string): string[] | undefined {
  const own = toolName === "browser_tabs" || toolName === "browser_close";
  const lines = (own ? section(text, "Result") : undefined) ?? section(text, "Open tabs");
  if (lines !== undefined) {
    if (lines[0]?.startsWith("No open tabs") === true) return [];
    return lines.flatMap((line) => {
      const url = TAB_LINE.exec(line)?.[1];
      return url === undefined ? [] : [url];
    });
  }
  const url = PAGE_LINE.exec(section(text, "Page")?.[0] ?? "")?.[1];
  return url === undefined ? undefined : [url];
}

function section(text: string, title: string): string[] | undefined {
  const lines = text.split("\n");
  const start = lines.indexOf(`### ${title}`);
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && line.startsWith("### "));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}
