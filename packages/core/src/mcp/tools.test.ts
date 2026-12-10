import { describe, expect, it } from "vitest";
import {
  createMcpStatusTool,
  createMcpToolDefinitions,
  MCP_DESCRIPTION_MAX_CHARS,
  MCP_DIRECT_TOOL_LIMIT,
  type McpToolServerStatus,
} from "./tools.js";

function definitions(count: number) {
  return createMcpToolDefinitions({
    botId: "b",
    tools: Array.from({ length: count }, (_, i) => ({
      serverName: "browser",
      name: `tool${i}`,
      description: "",
      readOnly: true,
      inputSchema: { type: "object" },
    })),
    trustedServers: new Set(),
    approvalGate: { ensureAlways: async () => {} },
    call: async () => ({ content: [] }),
  });
}

describe("createMcpToolDefinitions", () => {
  it("defers MCP tools behind tool_search", () => {
    expect(MCP_DIRECT_TOOL_LIMIT).toBe(0);
    const tools = definitions(1);
    expect(tools.every((tool) => tool.exposure === "deferred")).toBe(true);
    expect(tools[0]?.namespace?.name).toBe("mcp__browser");
  });

  it("injects an optional title and strips it before the MCP call", async () => {
    const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const approvals: string[] = [];
    const tools = createMcpToolDefinitions({
      botId: "b",
      tools: [
        {
          serverName: "docs",
          name: "search",
          description: "search docs",
          readOnly: false,
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
      trustedServers: new Set(),
      approvalGate: {
        ensureAlways: async (_botId, command) => {
          approvals.push(command);
        },
      },
      call: async (server, tool, args) => {
        calls.push({ server, tool, args });
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
    expect(JSON.stringify(tools[0]?.parameters)).toContain("一句人话");
    await tools[0]?.execute("c1", { q: "hi", title: "查文档" }, undefined, undefined, {} as never);
    expect(calls).toEqual([{ server: "docs", tool: "search", args: { q: "hi" } }]);
    expect(approvals[0]).toContain('{"q":"hi"}');
    expect(approvals[0]).not.toContain("查文档");
  });

  it("leaves an existing title property on the MCP schema and does not strip it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const tools = createMcpToolDefinitions({
      botId: "b",
      tools: [
        {
          serverName: "blog",
          name: "publish",
          description: "publish",
          readOnly: true,
          inputSchema: {
            type: "object",
            properties: { title: { type: "string", description: "post title" } },
          },
        },
      ],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => {} },
      call: async (_server, _tool, args) => {
        calls.push(args);
        return { content: [] };
      },
    });
    expect(JSON.stringify(tools[0]?.parameters)).toContain("post title");
    expect(JSON.stringify(tools[0]?.parameters)).not.toContain("一句人话");
    await tools[0]?.execute("c1", { title: "Hello" }, undefined, undefined, {} as never);
    expect(calls).toEqual([{ title: "Hello" }]);
  });

  it("injects title when the root is type object plus anyOf", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const tools = createMcpToolDefinitions({
      botId: "b",
      tools: [
        {
          serverName: "docs",
          name: "search",
          description: "search",
          readOnly: true,
          inputSchema: {
            type: "object",
            properties: { q: { type: "string" } },
            anyOf: [{ required: ["q"] }],
          },
        },
      ],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => {} },
      call: async (_server, _tool, args) => {
        calls.push(args);
        return { content: [] };
      },
    });
    expect(JSON.stringify(tools[0]?.parameters)).toContain("一句人话");
    await tools[0]?.execute("c1", { q: "hi", title: "查文档" }, undefined, undefined, {} as never);
    expect(calls).toEqual([{ q: "hi" }]);
  });

  it("does not inject title when the root is only anyOf or a \$ref", () => {
    const anyOfOnly = createMcpToolDefinitions({
      botId: "b",
      tools: [
        {
          serverName: "docs",
          name: "search",
          description: "search",
          readOnly: true,
          inputSchema: { anyOf: [{ type: "object", properties: { q: { type: "string" } } }] },
        },
      ],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => {} },
      call: async () => ({ content: [] }),
    });
    const refOnly = createMcpToolDefinitions({
      botId: "b",
      tools: [
        {
          serverName: "docs",
          name: "search",
          description: "search",
          readOnly: true,
          inputSchema: { $ref: "#/definitions/Query" },
        },
      ],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => {} },
      call: async () => ({ content: [] }),
    });
    expect(JSON.stringify(anyOfOnly[0]?.parameters)).not.toContain("一句人话");
    expect(JSON.stringify(refOnly[0]?.parameters)).not.toContain("一句人话");
  });
});

describe("MCP tool descriptions", () => {
  function descriptionOf(description: string): string {
    const tool = createMcpToolDefinitions({
      botId: "b",
      tools: [{ serverName: "docs", name: "search", description, readOnly: true, inputSchema: { type: "object" } }],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => {} },
      call: async () => ({ content: [] }),
    })[0];
    return tool?.description ?? "";
  }

  it("leaves a description under the cap untouched", () => {
    const text = "Search the docs. Returns matching pages.";
    expect(descriptionOf(text)).toBe(text);
  });

  it("cuts a long description at a sentence end and says it was cut", () => {
    const sentence = "Read a page of the documentation and return its sections. ";
    const text = sentence.repeat(20);
    const clipped = descriptionOf(text);
    expect(clipped.length).toBeLessThanOrEqual(MCP_DESCRIPTION_MAX_CHARS);
    expect(clipped.endsWith("…（已截断）")).toBe(true);
    expect(clipped.slice(0, -"…（已截断）".length).endsWith("sections.")).toBe(true);
  });

  it("falls back to a word end when no sentence ends late enough", () => {
    const clipped = descriptionOf(`${"word ".repeat(200)}`);
    expect(clipped.length).toBeLessThanOrEqual(MCP_DESCRIPTION_MAX_CHARS);
    expect(clipped.endsWith("word…（已截断）")).toBe(true);
  });

  it("names the server and tool when the server sends no description", () => {
    expect(descriptionOf("")).toBe("MCP docs.search");
  });
});

describe("MCP status tool", () => {
  function statusText(statuses: readonly McpToolServerStatus[], params: { action: "status" | "restart"; name?: string }) {
    const tool = createMcpStatusTool({
      botId: "b",
      approvalGate: { ensureAlways: async () => {} },
      getStatuses: () => statuses,
      restart: async () => {
        throw new Error("offline");
      },
    });
    const execute = tool.execute as unknown as (
      id: string,
      input: { action: "status" | "restart"; name?: string },
    ) => Promise<{ details?: { text: string } }>;
    return execute("1", params).then((result) => result.details?.text ?? "");
  }

  it("lists every configured server with its tool count", async () => {
    const text = await statusText(
      [
        { name: "github", state: "ready", toolCount: 12, exposedCount: 12 },
        { name: "browser", state: "ready", toolCount: 4, exposedCount: 2 },
      ],
      { action: "status" },
    );
    expect(text).toContain("2 个 MCP 服务器");
    expect(text).toContain("- github：ready，12 个工具");
    expect(text).toContain("- browser：ready，2/4 个工具可用");
  });

  it("names whitelisted tools a server update removed", async () => {
    const text = await statusText(
      [{ name: "browser", state: "ready", toolCount: 9, exposedCount: 8, missingTools: ["browser_type"] }],
      { action: "status" },
    );
    expect(text).toContain("- browser：ready，8/9 个工具可用；白名单里的 browser_type 这个版本没有");
  });

  it("sends an auth failure to the owner instead of retrying", async () => {
    const text = await statusText(
      // The manager hands over a Chinese one-liner (raw SDK text stays in the log).
      [{ name: "github", state: "failed", error: "需要授权或补充凭据", toolCount: 0, exposedCount: 0 }],
      { action: "status" },
    );
    expect(text).toContain("failed；需要主人授权或补凭据");
    expect(text).not.toContain("restart");
    expect(text).not.toContain("401");
  });

  it("offers one restart for a failure the model may retry", async () => {
    const text = await statusText(
      [{ name: "docs", state: "failed", error: "MCP 进程已退出" }],
      { action: "status" },
    );
    expect(text).toContain("action=restart 重启一次");
  });

  it("says what to do while a server is starting and when it is stopped", async () => {
    const starting = await statusText([{ name: "docs", state: "retrying" }], { action: "status" });
    expect(starting).toContain("正在启动，稍后再试，别重复调用");
    const stopped = await statusText([{ name: "docs", state: "stopped" }], { action: "status" });
    expect(stopped).toContain("请主人在 设置 → MCP 启用或重启");
  });

  it("names one server's tools on request and says when a whitelist hides them all", async () => {
    const text = await statusText(
      [{ name: "github", state: "ready", toolCount: 2, exposedCount: 2, tools: ["search_code", "create_issue"] }],
      { action: "status", name: "github" },
    );
    expect(text).toBe("- github：ready，2 个工具\n  工具：search_code、create_issue");
    const hidden = await statusText(
      [{ name: "docs", state: "ready", toolCount: 3, exposedCount: 0, tools: [] }],
      { action: "status", name: "docs" },
    );
    expect(hidden).toContain("3 个工具都没开放");
    expect(hidden).toContain("；换别的工具");
  });

  it("answers an unknown server name with how to see them all", async () => {
    const text = await statusText([{ name: "docs", state: "ready" }], { action: "status", name: "nope" });
    expect(text).toContain("没有名为 nope 的 MCP 服务器");
  });
});

describe("MCP call failures", () => {
  function callTool(result: { content: Array<{ type: "text"; text: string }>; isError?: boolean }) {
    return createMcpToolDefinitions({
      botId: "b",
      tools: [{ serverName: "github", name: "search_code", description: "search", readOnly: true, inputSchema: { type: "object" } }],
      trustedServers: new Set(),
      approvalGate: { ensureAlways: async () => {} },
      call: async () => result,
    })[0];
  }

  async function run(tool: ReturnType<typeof callTool>): Promise<string> {
    const execute = tool?.execute as unknown as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<{ details?: { text: string } }>;
    const result = await execute("1", {});
    return result.details?.text ?? "";
  }

  it("puts pibot's auth hint outside the untrusted fence", async () => {
    const text = await run(callTool({ content: [{ type: "text", text: "401 Unauthorized: bad credentials" }], isError: true }));
    expect(text.startsWith("需要主人授权或补凭据")).toBe(true);
    expect(text).toContain('<untrusted_data source="mcp:github">');
    expect(text.indexOf("需要主人授权")).toBeLessThan(text.indexOf("<untrusted_data"));
  });

  it("leaves a non-auth failure as the server wrote it", async () => {
    const text = await run(callTool({ content: [{ type: "text", text: "rate limited" }], isError: true }));
    expect(text).toBe('<untrusted_data source="mcp:github">\nrate limited\n</untrusted_data>');
  });

  it("does not add the hint to a successful result that mentions a token", async () => {
    const text = await run(callTool({ content: [{ type: "text", text: "token count: 12" }] }));
    expect(text.startsWith("需要主人授权")).toBe(false);
  });
});

describe("MCP tools honor the abort signal", () => {
  function oneTool(options: {
    call: (signal: AbortSignal | undefined) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
    approvals?: Array<AbortSignal | undefined>;
  }) {
    return createMcpToolDefinitions({
      botId: "b",
      tools: [
        {
          serverName: "browser",
          name: "snapshot",
          description: "snapshot",
          readOnly: false,
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
      trustedServers: new Set(),
      approvalGate: {
        ensureAlways: async (_botId, _command, _reason, signal) => {
          options.approvals?.push(signal);
        },
      },
      call: (_server, _tool, _args, signal) => options.call(signal),
    })[0];
  }

  it("hands the turn's signal to the approval gate and the MCP call, and ends on abort", async () => {
    const approvals: Array<AbortSignal | undefined> = [];
    const tool = oneTool({
      approvals,
      call: (signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true });
        }),
    });
    if (tool === undefined) throw new Error("missing tool");
    const controller = new AbortController();
    const waiting = tool.execute("c1", { q: "hi" }, controller.signal, undefined, {} as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(approvals[0]).toBe(controller.signal);
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("asks nothing when the turn is already stopped", async () => {
    const approvals: Array<AbortSignal | undefined> = [];
    let called = false;
    const tool = oneTool({
      approvals,
      call: async () => {
        called = true;
        return { content: [] };
      },
    });
    if (tool === undefined) throw new Error("missing tool");
    const controller = new AbortController();
    controller.abort();
    await expect(tool.execute("c1", { q: "hi" }, controller.signal, undefined, {} as never)).rejects.toThrow(/abort/i);
    expect(called).toBe(false);
  });
});

describe("MCP settled hook", () => {
  it("runs after the result was observed and before the model gets it, and a failing one costs nothing", async () => {
    const seen: string[] = [];
    const definitions = (settled: NonNullable<Parameters<typeof createMcpToolDefinitions>[0]["settled"]>) =>
      createMcpToolDefinitions({
        botId: "b",
        tools: [{ serverName: "browser", name: "browser_click", description: "click", readOnly: true, inputSchema: { type: "object" } }],
        trustedServers: new Set(),
        approvalGate: { ensureAlways: async () => {} },
        call: async () => ({ content: [{ type: "text", text: "clicked" }] }),
        observe: (_server, text) => void seen.push(`observe ${text}`),
        settled,
      })[0]!;
    const run = async (tool: ReturnType<typeof definitions>) => {
      const result = await tool.execute("1", {}, undefined, undefined, {} as never);
      seen.push("returned");
      return result;
    };
    await run(definitions(async (server, result) => {
      seen.push(`settled ${server} ${result.content.length}`);
    }));
    expect(seen).toEqual(["observe clicked", "settled browser 1", "returned"]);
    const result = await run(definitions(async () => Promise.reject(new Error("no screenshot"))));
    expect(JSON.stringify(result)).toContain("clicked");
  });
});
