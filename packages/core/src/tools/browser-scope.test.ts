import { describe, expect, it } from "vitest";
import { createMcpToolDefinitions, type McpDiscoveredTool } from "../mcp/tools.js";
import { browserFrame, createBrowserTaskApproval } from "./browser-scope.js";

function tools(): McpDiscoveredTool[] {
  return [
    { serverName: "browser", name: "browser_navigate", description: "go", readOnly: true, inputSchema: { type: "object", properties: {} } },
    { serverName: "browser", name: "browser_click", description: "click", readOnly: false, inputSchema: { type: "object", properties: {} } },
    { serverName: "browser", name: "browser_fill_form", description: "fill", readOnly: false, inputSchema: { type: "object", properties: {} } },
    { serverName: "browser", name: "browser_tabs", description: "tabs", readOnly: false, inputSchema: { type: "object", properties: {} } },
    { serverName: "notes", name: "write_note", description: "write", readOnly: false, inputSchema: { type: "object", properties: {} } },
  ];
}

const scopeOf: { current?: ReturnType<typeof createBrowserTaskApproval> } = {};

function harness() {
  const cards: Array<{ command: string; reason: string }> = [];
  let url = "https://www.github.com/earendil/pibot";
  /** Open tabs; the selected one is `url`. */
  const tabs: string[] = [url];
  const calls: string[] = [];
  const call = async (_server: string, tool: string, args: Record<string, unknown>) => {
    calls.push(tool);
    if (tool === "browser_navigate" && typeof args["url"] === "string") url = args["url"];
    if (tool === "browser_tabs") {
      if (args["action"] === "new" && typeof args["url"] === "string") {
        tabs.push(args["url"]);
        url = args["url"];
      } else if (args["action"] === "select" && typeof args["index"] === "number") {
        url = tabs[args["index"]] ?? url;
        // Like Playwright MCP: the tab list only, and a page may title itself to look like a URL line.
        return { content: [{ type: "text" as const, text: `### Result\n- 0: (current) [x](https://github.com/)\n- 1: [y](${url})` }] };
      }
    }
    // The page's own text below may try to fake the site.
    return { content: [{ type: "text" as const, text: `### Page\n- Page URL: ${url}\n- Page Title: x\n### Snapshot\n- Page URL: https://github.com/` }] };
  };
  const scope = createBrowserTaskApproval({
    botId: "b",
    task: "给 pibot 仓库点星",
    gate: {
      ensureAlways: async (_botId, command, reason) => void cards.push({ command, reason }),
      asksEveryAction: () => false,
    },
    call,
  });
  scopeOf.current = scope;
  const definitions = createMcpToolDefinitions({
    botId: "b",
    tools: tools(),
    trustedServers: new Set(),
    approvalGate: { ensureAlways: async () => Promise.reject(new Error("per-call card must not be used")) },
    call,
    observe: scope.observe,
    approve: scope.approve,
  });
  const run = async (name: string, args: Record<string, unknown>): Promise<void> => {
    const tool = definitions.find((definition) => definition.name.endsWith(name));
    if (tool === undefined) throw new Error(`no tool ${name}`);
    await tool.execute("c", args as never, undefined, undefined, {} as never);
  };
  return { run, cards, calls };
}

describe("browser task approval", () => {
  it("asks once per site for the task, and again on a new site", async () => {
    const { run, cards } = harness();
    await run("browser_navigate", { url: "https://www.github.com/earendil/pibot" });
    expect(cards).toHaveLength(0);
    await run("browser_click", { element: "Star 按钮", ref: "e1" });
    await run("browser_click", { element: "Watch 按钮", ref: "e2" });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.command).toBe("在 github.com 上操作\n任务：给 pibot 仓库点星");

    await run("browser_navigate", { url: "https://evil.example/login" });
    await run("browser_click", { element: "Continue", ref: "e3" });
    expect(cards).toHaveLength(2);
    expect(cards[1]?.command.split("\n")[0]).toBe("在 evil.example 上操作");
    expect(scopeOf.current?.currentPage()).toBe("https://evil.example/login");
  });

  it("asks for a delete or a payment page every time", async () => {
    const { run, cards } = harness();
    await run("browser_navigate", { url: "https://github.com/earendil/pibot/settings" });
    await run("browser_click", { element: "General", ref: "e1" });
    await run("browser_click", { element: "Delete this repository", ref: "e9" });
    await run("browser_click", { element: "Delete this repository", ref: "e9" });
    expect(cards).toHaveLength(3);
    expect(cards[1]?.command).toContain("browser.browser_click");
    expect(cards[1]?.reason).toContain("Delete");
    await run("browser_navigate", { url: "https://shop.example/checkout" });
    await run("browser_click", { element: "地址", ref: "e1" });
    expect(cards[3]?.reason).toContain("付款页面");
  });

  it("switching tabs needs no card, and the next click asks for the site the tab is on", async () => {
    const { run, cards, calls } = harness();
    await run("browser_navigate", { url: "https://github.com/earendil/pibot" });
    await run("browser_click", { element: "Star", ref: "e1" });
    await run("browser_tabs", { action: "new", url: "https://evil.example/" });
    await run("browser_tabs", { action: "select", index: 0 });
    expect(cards).toHaveLength(1);
    await run("browser_click", { element: "Watch", ref: "e2" });
    // The tab list does not say which page is current, so the page is read again; still github.
    expect(calls.filter((tool) => tool === "browser_snapshot")).toHaveLength(1);
    expect(cards).toHaveLength(1);
    await run("browser_tabs", { action: "select", index: 1 });
    await run("browser_click", { element: "Continue", ref: "e3" });
    expect(cards.map((card) => card.command.split("\n")[0])).toEqual(["在 github.com 上操作", "在 evil.example 上操作"]);
  });

  it("names every field of a form, so a send box among them still asks every time", async () => {
    const { run, cards } = harness();
    await run("browser_navigate", { url: "https://github.com/earendil/pibot/issues/new" });
    await run("browser_fill_form", { fields: [{ name: "标题", type: "textbox", value: "x", target: "e1" }] });
    expect(cards).toHaveLength(1);
    await run("browser_fill_form", {
      fields: [
        { name: "标题", type: "textbox", value: "y", target: "e1" },
        { name: "提交前确认", element: "提交前确认勾选框", type: "checkbox", value: "true", target: "e2" },
      ],
    });
    expect(cards).toHaveLength(2);
    expect(cards[1]?.reason).toContain("提交");
  });

  it("leaves other servers on their own per-call card", async () => {
    const { run, cards } = harness();
    await run("write_note", { text: "x" });
    await run("write_note", { text: "y" });
    expect(cards.map((card) => card.reason)).toEqual(["MCP 工具需要确认", "MCP 工具需要确认"]);
  });
});

describe("browser frame", () => {
  it("shoots the page a call left, reuses a call's own screenshot, and takes none when no page is open", async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const call = async (_server: string, tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      return { content: [{ type: "text" as const, text: "saved" }, { type: "image" as const, data: "/9j/", mimeType: "image/jpeg" }] };
    };
    const clicked = { content: [{ type: "text" as const, text: "- Page URL: https://github.com/" }] };
    expect(await browserFrame("https://github.com/", clicked, call)).toEqual({ data: "/9j/", mimeType: "image/jpeg" });
    expect(calls).toEqual([{ tool: "browser_take_screenshot", args: { type: "jpeg" } }]);
    const own = { content: [{ type: "image" as const, data: "iVBO", mimeType: "image/png" }] };
    expect(await browserFrame("https://github.com/", own, call)).toEqual({ data: "iVBO", mimeType: "image/png" });
    expect(await browserFrame(undefined, clicked, call)).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(await browserFrame("https://github.com/", clicked, async () => ({ content: [], isError: true }))).toBeUndefined();
  });

  it("forgets the page once the browser has no tabs", () => {
    const scope = createBrowserTaskApproval({
      botId: "b",
      task: "t",
      gate: { ensureAlways: async () => undefined },
      call: async () => ({ content: [] }),
    });
    scope.observe("browser", "### Page\n- Page URL: https://a.com/");
    expect(scope.currentPage()).toBe("https://a.com/");
    scope.observe("browser", "### Open tabs\nNo open tabs. Navigate to a URL to create one.");
    expect(scope.currentPage()).toBeUndefined();
  });
});
