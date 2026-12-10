import { describe, expect, it } from "vitest";
import { createMcpToolDefinitions, type McpDiscoveredTool } from "../mcp/tools.js";
import { createBrowserTabLedger } from "./browser-tabs.js";

/**
 * Playwright MCP 0.0.83's tab model: pages in creation order, new ones appended, closed ones spliced
 * out, the current one kept on close by index. Replies are rendered the way its Response does.
 */
function fakeBrowser(initial: string[] = []) {
  const tabs = initial.map((url) => ({ url }));
  let current = tabs.length === 0 ? -1 : 0;
  const lines = (): string[] =>
    tabs.length === 0
      ? ["No open tabs. Navigate to a URL to create one."]
      : tabs.map((tab, index) => `- ${String(index)}:${index === current ? " (current)" : ""} [${tab.url}](${tab.url})`);
  const header = (): string => {
    const page = `### Page\n- Page URL: ${tabs[current]?.url ?? ""}\n- Page Title: x`;
    return tabs.length === 1 ? page : `### Open tabs\n${lines().join("\n")}\n${page}`;
  };
  const ensureTab = (): void => {
    if (current !== -1) return;
    tabs.push({ url: "about:blank" });
    current = tabs.length - 1;
  };
  const close = (index: number): void => {
    tabs.splice(index, 1);
    if (current >= tabs.length || index < current) current = Math.max(current - 1, tabs.length === 0 ? -1 : 0);
    if (tabs.length === 0) current = -1;
  };
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const call = async (_server: string, tool: string, args: Record<string, unknown>) => {
    if (tool === "browser_tabs") {
      if (args["action"] === "list") ensureTab();
      if (args["action"] === "new") {
        tabs.push({ url: typeof args["url"] === "string" ? args["url"] : "about:blank" });
        current = tabs.length - 1;
      }
      if (args["action"] === "close") close(typeof args["index"] === "number" ? args["index"] : current);
      if (args["action"] === "select" && typeof args["index"] === "number") current = args["index"];
      return reply(`### Result\n${lines().join("\n")}`);
    }
    if (tool === "browser_navigate" && typeof args["url"] === "string") {
      ensureTab();
      const tab = tabs[current];
      if (tab !== undefined) tab.url = args["url"];
    }
    // A click on a target=_blank link opens a popup; the current tab stays.
    if (tool === "browser_click" && typeof args["popup"] === "string") tabs.push({ url: args["popup"] });
    // The page's own text may try to look like a tab list.
    return reply(`${header()}\n### Snapshot\n- text: "- 0: [x](https://fake.example/)"`);
  };
  return {
    call,
    urls: () => tabs.map((tab) => tab.url),
    /** The owner, on the shared screen: a tab of their own, or a tab moved. */
    ownerOpens: (url: string) => void tabs.push({ url }),
  };
}

const TOOLS: McpDiscoveredTool[] = ["browser_navigate", "browser_click", "browser_tabs"].map((name) => ({
  serverName: "browser",
  name,
  description: name,
  readOnly: name === "browser_navigate",
  inputSchema: { type: "object", properties: {} },
}));

/** One browser task, wired like the server does: the ledger sees each reply through observe. */
async function startTask(browser: ReturnType<typeof fakeBrowser>) {
  const tabs = createBrowserTabLedger({ call: browser.call });
  await tabs.begin();
  const definitions = createMcpToolDefinitions({
    botId: "b",
    tools: TOOLS,
    trustedServers: new Set(),
    approvalGate: { ensureAlways: async () => undefined },
    call: browser.call,
    approve: async () => undefined,
    observe: tabs.observe,
  });
  const run = async (name: string, args: Record<string, unknown>): Promise<void> => {
    const tool = definitions.find((definition) => definition.name.endsWith(name));
    if (tool === undefined) throw new Error(`no tool ${name}`);
    await tool.execute("c", args as never, undefined, undefined, {} as never);
  };
  const handOver = async (owner: () => void): Promise<void> => {
    await tabs.sync("task");
    owner();
    await tabs.sync("owner");
  };
  return { run, handOver, end: () => tabs.closeOwn() };
}

describe("browser tab ledger", () => {
  it("closes what a task opened, so the next task's helper does not see its pages", async () => {
    const browser = fakeBrowser();
    const a = await startTask(browser);
    await a.run("browser_navigate", { url: "https://mail.example/inbox" });
    await a.run("browser_click", { element: "打开附件", ref: "e1", popup: "https://mail.example/attachment/1" });
    await a.run("browser_tabs", { action: "new", url: "https://bank.example/statement" });
    await a.end();
    expect(browser.urls()).toEqual([]);

    const b = await startTask(browser);
    const seen: string[] = [];
    const listed = await browser.call("browser", "browser_tabs", { action: "list" });
    for (const block of listed.content) seen.push(block.text);
    expect(seen.join("\n")).not.toMatch(/mail\.example|bank\.example/);
    await b.end();
  });

  it("leaves a tab that was open before the task, and closes one the task moved away", async () => {
    const browser = fakeBrowser(["https://docs.example/owner-notes", "https://news.example/"]);
    const task = await startTask(browser);
    // The current tab (the owner's notes) is navigated by the task: it is the task's now.
    await task.run("browser_navigate", { url: "https://shop.example/cart" });
    await task.run("browser_tabs", { action: "new", url: "https://shop.example/item" });
    await task.end();
    expect(browser.urls()).toEqual(["https://news.example/"]);
  });

  it("keeps what the owner opened during a hand-over, and still closes the task's tab the owner used", async () => {
    const browser = fakeBrowser();
    const task = await startTask(browser);
    await task.run("browser_navigate", { url: "https://github.com/login" });
    await task.handOver(() => browser.ownerOpens("https://authenticator.example/codes"));
    await task.run("browser_tabs", { action: "new", url: "https://github.com/settings" });
    await task.end();
    expect(browser.urls()).toEqual(["https://authenticator.example/codes"]);
  });

  it("follows a close by index, so the tabs after it keep their owner", async () => {
    const browser = fakeBrowser(["https://keep.example/"]);
    const task = await startTask(browser);
    await task.run("browser_tabs", { action: "new", url: "https://a.example/" });
    await task.run("browser_tabs", { action: "new", url: "https://b.example/" });
    await task.run("browser_tabs", { action: "close", index: 1 });
    await task.handOver(() => browser.ownerOpens("https://owner.example/"));
    await task.end();
    expect(browser.urls()).toEqual(["https://keep.example/", "https://owner.example/"]);
  });

  it("closes nothing when the starting tabs could not be read", async () => {
    const browser = fakeBrowser(["https://keep.example/"]);
    const tabs = createBrowserTabLedger({ call: async () => Promise.reject(new Error("browser down")) });
    await tabs.begin();
    tabs.observe("browser", "### Page\n- Page URL: https://x.example/", "browser_navigate");
    await tabs.closeOwn();
    expect(browser.urls()).toEqual(["https://keep.example/"]);
  });
});
