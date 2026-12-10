import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerFakeProvider } from "../fake-provider.js";
import { createMcpManager, type McpManager, type StoredMcpServer } from "../mcp/manager.js";
import { createBrowserTaskApproval } from "./browser-scope.js";
import { createInProcessChildSession } from "./subagent.js";

/**
 * A browser helper's script against the real Playwright MCP and Chromium. Opt in with
 * PIBOT_BROWSER_IT=1 once `npx -y @playwright/mcp@0.0.83` and its Chromium are installed; it needs
 * no network, the pages are served from this process.
 */
const describeIntegration =
  process.env["PIBOT_BROWSER_IT"] === "1" && existsSync(join(homedir(), ".npm", "_npx")) ? describe : describe.skip;

const PAGE_A = `<title>A</title><h1>Page A</h1><form><label>Name <input name="n"></label>
<button type="button" onclick="document.querySelector('h1').textContent = 'Saved ' + document.querySelector('input').value">Save</button></form>`;
const PAGE_B = `<title>B</title><h1>Page B</h1><button type="button" onclick="document.querySelector('h1').textContent = 'Gone'">Delete account</button>`;

describeIntegration("a browser helper script on the real browser", () => {
  const root = mkdtempSync(join(tmpdir(), "pibot-browser-it-"));
  let server: Server;
  let port = 0;
  let manager: McpManager;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(request.url?.startsWith("/b") === true ? PAGE_B : PAGE_A);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    let stored: StoredMcpServer[] = [
      {
        name: "browser",
        command: "npx",
        args: ["-y", "@playwright/mcp@0.0.83", "--headless", "--isolated", "--browser", "chromium"],
        url: null,
        enabled: true,
        trusted: false,
        tools: ["browser_navigate", "browser_snapshot", "browser_find", "browser_click", "browser_fill_form", "browser_tabs"],
      },
    ];
    manager = createMcpManager({
      cwd: root,
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      getEnv: () => ({}),
      setEnv: () => undefined,
      deleteEnv: () => undefined,
      approvalGate: { ensureAlways: async () => Promise.reject(new Error("per-call card must not be used")) },
      connectTimeoutMs: 60_000,
      callTimeoutMs: 30_000,
    });
    await manager.startAll();
    for (let i = 0; i < 600 && manager.list()[0]?.status !== "ready"; i += 1) await new Promise((r) => setTimeout(r, 100));
  }, 90_000);

  afterAll(async () => {
    await manager.stopAll();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("runs the steps in one call, asks once per site and for the delete, and returns only the script's answer", async () => {
    expect(manager.list()[0]?.status).toBe("ready");
    const cards: Array<{ command: string; reason: string }> = [];
    const scope = createBrowserTaskApproval({
      botId: "b",
      task: "填名字并保存，再删除测试账号",
      gate: { ensureAlways: async (_botId, command, reason) => void cards.push({ command, reason }) },
      call: (serverName, tool, args) => manager.callTool(serverName, tool, args),
    });
    const tools = manager.toolDefinitions("b", { approve: scope.approve, observe: scope.observe });
    const script = [
      `await tools.mcp__browser__browser_navigate({ url: "http://127.0.0.1:${String(port)}/" });`,
      'await tools.mcp__browser__browser_fill_form({ fields: [{ target: "input[name=n]", name: "Name", type: "textbox", value: "Bob" }] });',
      'await tools.mcp__browser__browser_click({ target: "form button", element: "Save" });',
      'const saved = await tools.mcp__browser__browser_find({ text: "Saved" });',
      `await tools.mcp__browser__browser_navigate({ url: "http://localhost:${String(port)}/b" });`,
      'await tools.mcp__browser__browser_click({ target: "button", element: "Delete account" });',
      'const gone = await tools.mcp__browser__browser_find({ text: "Gone" });',
      'return { saved: saved.includes("Saved Bob"), gone: gone.includes("Gone") };',
    ].join("\n");
    registerFakeProvider();
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    let seen = "";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: script })]),
      (context) => {
        seen = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("完成");
      },
    ]);
    const child = await createInProcessChildSession({
      botId: "b",
      dataDir: root,
      model: "fake/echo",
      role: "browser",
      tools,
      nativeProviders: [faux.provider],
    });
    expect(await child.prompt("任务：填名字并保存，再删除测试账号")).toBe("完成");
    await child.dispose();

    expect(seen).toContain("Script completed");
    expect(seen).toContain('\\"saved\\":true');
    expect(seen).toContain('\\"gone\\":true');
    expect(seen).not.toContain("Page URL");
    expect(cards.map((card) => card.command.split("\n")[0])).toEqual([
      "在 127.0.0.1 上操作",
      'browser.browser_click {"target":"button","element":"Delete account"}',
    ]);
    expect(cards[1]?.reason).toContain("Delete");
  }, 120_000);
});
