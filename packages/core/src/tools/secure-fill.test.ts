import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { registerFakeProvider } from "../fake-provider.js";
import { createMcpToolDefinitions, type McpToolCall } from "../mcp/tools.js";
import { createBrowserSecureFill, normalizeSite, SECURE_FILL_MASK, type SiteSecret } from "./secure-fill.js";
import { createInProcessChildSession } from "./subagent.js";
import { APPROVAL_DENIED_ERROR } from "../exec/gate.js";

const VALUE = "hunter2-\"quoted\"-Secret";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeBrowser {
  call: McpToolCall;
  typed: Array<Record<string, unknown>>;
  /** Every browser tool this fake was asked for, so a test can prove a call never happened. */
  calls: string[];
  /** What the page "shows" in a snapshot: typed values echo back, like Playwright's aria snapshot. */
  page: string[];
}

function fakeBrowser(url: string | (() => string)): FakeBrowser {
  const typed: Array<Record<string, unknown>> = [];
  const page: string[] = [];
  const calls: string[] = [];
  const call: McpToolCall = async (_server, tool, args) => {
    calls.push(tool);
    if (tool === "browser_evaluate") {
      const href = typeof url === "function" ? url() : url;
      return { content: [{ type: "text", text: `### Result\n"pibot-url:${href}"` }] };
    }
    if (tool === "browser_type") {
      typed.push(args);
      page.push(String(args["text"]));
      return { content: [{ type: "text", text: `await page.fill(${JSON.stringify(args["text"])});` }] };
    }
    if (tool === "browser_snapshot") {
      return { content: [{ type: "text", text: `- textbox "密码": ${page.join(" ")}\n- json ${JSON.stringify(page)}` }] };
    }
    return { content: [{ type: "text", text: "?" }], isError: true };
  };
  return { call, typed, page, calls };
}

function setup(url: string, secrets: Record<string, SiteSecret>) {
  const browser = fakeBrowser(url);
  const approvals: string[] = [];
  const fill = createBrowserSecureFill({
    botId: "b1",
    getSecret: (key) => secrets[key],
    call: browser.call,
    approvalGate: {
      ensureAlways: async (_botId, command, reason) => {
        approvals.push(`${command} ${reason}`);
      },
    },
  });
  return { browser, approvals, fill };
}

async function run(fill: ReturnType<typeof setup>["fill"], fills: Array<{ target: string; secret: string }>): Promise<string> {
  const result = await fill.tool.execute("c1", { fills }, undefined, undefined, {} as never);
  return JSON.stringify(result);
}

describe("normalizeSite", () => {
  it("keeps the host name only", () => {
    expect(normalizeSite("https://www.GitHub.com/login")).toBe("github.com");
    expect(normalizeSite("accounts.google.com")).toBe("accounts.google.com");
    expect(normalizeSite("不是网址")).toBeUndefined();
  });
});

describe("browser_secure_fill", () => {
  it("refuses filling when the page changed to another site during approval", async () => {
    let url = "https://example.com/login";
    const browser = fakeBrowser(() => url);
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => ({ value: VALUE, site: "example.com" }),
      call: browser.call,
      approvalGate: { ensureAlways: async () => { url = "https://evil.example.net/login"; } },
    });
    expect(await run(fill, [{ target: "#password", secret: "PW" }])).toContain("拒绝");
    expect(browser.typed).toEqual([]);
  });

  it("types the real value but never returns or approves it", async () => {
    const { browser, approvals, fill } = setup("https://login.example.com/x", {
      PW: { value: VALUE, site: "example.com" },
    });
    const text = await run(fill, [{ target: "e12", secret: "PW" }]);
    expect(text).toContain("已填写");
    expect(text).not.toContain("hunter2");
    expect(approvals.join("\n")).not.toContain("hunter2");
    expect(approvals[0]).toContain("login.example.com");
    expect(browser.typed).toEqual([{ target: "e12", element: "密钥输入框", text: VALUE }]);
  });

  it("masks a password the owner typed over the screen once it reads the page's password fields", async () => {
    let fields: unknown = [VALUE, "abc"];
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => undefined,
      // Playwright MCP 0.0.83's own output for an evaluate that returns an array.
      call: async (_server, tool) => {
        expect(tool).toBe("browser_evaluate");
        if (fields instanceof Error) throw fields;
        return { content: [{ type: "text", text: `### Result\n${JSON.stringify(fields, null, 2)}\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate('() => …');\n\`\`\`` }] };
      },
      approvalGate: { ensureAlways: async () => undefined },
    });
    const snapshot = `- textbox "Password" [active] [ref=e3]: ${VALUE}\n- textbox "PIN": abc`;
    expect(fill.redact(snapshot)).toBe(snapshot);
    await fill.rememberPasswordFields();
    expect(fill.redact(snapshot)).toBe(`- textbox "Password" [active] [ref=e3]: ${SECURE_FILL_MASK}\n- textbox "PIN": abc`);

    fields = new Error("no page open");
    await expect(fill.rememberPasswordFields()).resolves.toBeUndefined();
    const stop = new AbortController();
    stop.abort();
    await expect(fill.rememberPasswordFields(stop.signal)).rejects.toThrow("no page open");
  });

  it("refuses unknown keys, unbound secrets and other sites", async () => {
    const { browser, fill } = setup("https://evil.example.net/login", {
      PW: { value: VALUE, site: "example.com" },
      LOOSE: { value: VALUE, site: undefined },
    });
    const text = await run(fill, [
      { target: "e1", secret: "NOPE" },
      { target: "e2", secret: "LOOSE" },
      { target: "e3", secret: "PW" },
    ]);
    expect(text).toContain("没有这个密钥");
    expect(text).toContain("没有绑定网站");
    expect(text).toContain("只能用于 example.com");
    expect(text).not.toContain("hunter2");
    expect(browser.typed).toEqual([]);
  });

  it("does not match a look-alike host", async () => {
    const { browser, fill } = setup("https://example.com.evil.io/", { PW: { value: VALUE, site: "example.com" } });
    expect(await run(fill, [{ target: "e1", secret: "PW" }])).toContain("拒绝");
    expect(browser.typed).toEqual([]);
  });

  it("returns a refusal when the owner denies the approval", async () => {
    const browser = fakeBrowser("https://example.com/");
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => ({ value: VALUE, site: "example.com" }),
      call: browser.call,
      approvalGate: {
        ensureAlways: async () => {
          throw new Error(APPROVAL_DENIED_ERROR);
        },
      },
    });
    expect(await run(fill, [{ target: "e1", secret: "PW" }])).toContain(`拒绝：${APPROVAL_DENIED_ERROR}`);
    expect(browser.typed).toEqual([]);
  });

  it("stops trying one key after three refusals in a row", async () => {
    const { browser, fill } = setup("https://evil.example.net/login", { PW: { value: VALUE, site: "example.com" } });
    const first = await run(fill, [{ target: "e1", secret: "PW" }]);
    expect(first).toContain("只能用于 example.com");
    expect(first).not.toContain("不要再试");
    expect(await run(fill, [{ target: "e1", secret: "PW" }])).not.toContain("不要再试");
    expect(await run(fill, [{ target: "e1", secret: "PW" }])).toContain("已连续被拒 3 次，不要再试");
    const blocked = await run(fill, [{ target: "e1", secret: "PW" }]);
    expect(blocked).toContain("连续被拒 3 次，不要再试");
    // The fourth call never reaches the browser: three page checks and nothing typed.
    expect(browser.calls).toEqual(["browser_evaluate", "browser_evaluate", "browser_evaluate"]);
    expect(browser.typed).toEqual([]);
  });

  it("counts refusals in a row, so one success clears the count", async () => {
    let url = "https://evil.example.net/login";
    const browser = fakeBrowser(() => url);
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => ({ value: VALUE, site: "example.com" }),
      call: browser.call,
      approvalGate: { ensureAlways: async () => undefined },
    });
    await run(fill, [{ target: "e1", secret: "PW" }]);
    await run(fill, [{ target: "e1", secret: "PW" }]);
    url = "https://example.com/login";
    expect(await run(fill, [{ target: "e1", secret: "PW" }])).toContain("已填写");
    url = "https://evil.example.net/login";
    const again = await run(fill, [{ target: "e1", secret: "PW" }]);
    expect(again).toContain("只能用于 example.com");
    expect(again).not.toContain("不要再试");
  });

  it("does not count a browser failure as a refusal", async () => {
    const typed: string[] = [];
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => ({ value: VALUE, site: "example.com" }),
      call: async (_server, tool) => {
        typed.push(tool);
        if (tool === "browser_evaluate") return { content: [{ type: "text", text: "pibot-url:https://example.com/" }] };
        return { content: [{ type: "text", text: "boom" }], isError: true };
      },
      approvalGate: { ensureAlways: async () => undefined },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await run(fill, [{ target: "e1", secret: "PW" }])).toContain("没能填进去");
    }
    expect(typed.filter((tool) => tool === "browser_type")).toHaveLength(3);
  });

  it("masks looked-up values in other browser output, raw and JSON-escaped", async () => {
    const { fill } = setup("https://example.com/", { PW: { value: VALUE, site: "example.com" } });
    expect(fill.redact(VALUE)).toBe(VALUE);
    await run(fill, [{ target: "e1", secret: "PW" }]);
    expect(fill.redact(`a ${VALUE} b ${JSON.stringify(VALUE)}`)).toBe(`a ${SECURE_FILL_MASK} b "${SECURE_FILL_MASK}"`);
  });

  it("keeps the value out of a browser child's transcript, progress and answer", async () => {
    registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-secure-fill-"));
    dirs.push(dataDir);
    const sessionFile = join(dataDir, "subagents", "b1", "job.jsonl");
    const { browser, approvals, fill } = setup("https://github.com/login", { GH_PW: { value: VALUE, site: "github.com" } });
    const mcpTools = createMcpToolDefinitions({
      botId: "b1",
      tools: [{ serverName: "browser", name: "browser_snapshot", description: "snapshot", readOnly: true, inputSchema: {} }],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => undefined },
      call: browser.call,
      redact: fill.redact,
    });
    const faux = fauxProvider({
      provider: "fake",
      api: "faux",
      models: [{ id: "echo", name: "离线演示模型", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      tokenSize: { min: 1, max: 1 },
    });
    let lastContext = "";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("browser_secure_fill", { fills: [{ target: "e5", secret: "GH_PW" }] })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("mcp__browser__browser_snapshot", {})], { stopReason: "toolUse" }),
      (context) => {
        lastContext = JSON.stringify(context);
        return fauxAssistantMessage("已登录 https://github.com/");
      },
    ]);
    const progress: string[] = [];
    const child = await createInProcessChildSession({
      botId: "b1",
      dataDir,
      model: "fake/echo",
      role: "browser",
      sessionFile,
      tools: [...mcpTools, fill.tool],
      nativeProviders: [faux.provider],
      onProgress: (text) => progress.push(text),
    });
    const answer = await child.prompt("任务：用密钥 GH_PW 登录 github.com");
    await child.dispose();

    expect(browser.typed).toHaveLength(1);
    expect(lastContext).toContain(SECURE_FILL_MASK);
    const emitted = [answer, lastContext, progress.join("\n"), approvals.join("\n"), readFileSync(sessionFile, "utf8")];
    for (const text of emitted) {
      expect(text).not.toContain("hunter2");
    }
  });
});

describe("browser_secure_fill honors the abort signal", () => {
  it("ends the call when the browser never answers", async () => {
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => ({ value: VALUE, site: "example.com" }),
      call: (_server, _tool, _args, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
        }),
      approvalGate: { ensureAlways: async () => undefined },
    });
    const controller = new AbortController();
    const waiting = fill.tool.execute(
      "c1",
      { fills: [{ target: "e1", secret: "PW" }] },
      controller.signal,
      undefined,
      {} as never,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not report a stopped turn as an approval refusal", async () => {
    const browser = fakeBrowser("https://example.com/");
    const controller = new AbortController();
    const fill = createBrowserSecureFill({
      botId: "b1",
      getSecret: () => ({ value: VALUE, site: "example.com" }),
      call: browser.call,
      approvalGate: {
        // Same contract as the real gate: it rejects as an abort once the turn is stopped.
        ensureAlways: async (_botId, _command, _reason, signal) => {
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
          });
        },
      },
    });
    const waiting = fill.tool.execute(
      "c1",
      { fills: [{ target: "e1", secret: "PW" }] },
      controller.signal,
      undefined,
      {} as never,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(browser.typed).toEqual([]);
  });
});
