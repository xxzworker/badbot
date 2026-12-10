#!/usr/bin/env node
/**
 * Tiny MCP server used by pibot tests. Stdio only. No network.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeFileSync } from "node:fs";

if (process.env["MCP_PID_FILE"] !== undefined) {
  writeFileSync(process.env["MCP_PID_FILE"], String(process.pid));
}

const delayMs = Number(process.env["MCP_DELAY_MS"] ?? "0");
if (Number.isFinite(delayMs) && delayMs > 0) {
  await new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}
const stderrText = process.env["MCP_STDERR"];
if (stderrText !== undefined && stderrText !== "") {
  for (const line of stderrText.split("\n")) {
    console.error(line);
  }
}
if (process.env["MCP_CRASH"] === "1") {
  process.exit(1);
}

const server = new Server({ name: "pibot-echo", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });

const tools = [
    {
      name: "echo",
      description: "Echo text back",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "text to echo" } },
        required: ["text"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "mutate",
      description: "A mutating tool that needs approval",
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
      },
    },
    {
      name: "browser_navigate",
      description: "Browser-named tool; unannotated like Playwright MCP 0.0.83",
      inputSchema: { type: "object", properties: { url: { type: "string" } } },
    },
    {
      name: "browser_click",
      description: "Browser-named tool that needs approval",
      inputSchema: { type: "object", properties: { element: { type: "string" } } },
    },
];

// MCP_EXTRA=1 adds tools for result shapes and list changes, kept out of the default count.
if (process.env["MCP_EXTRA"] === "1") {
  tools.push(
    { name: "files", description: "Embedded and linked files", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "structured", description: "Structured content only", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "grow", description: "Adds a tool and says the list changed", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  );
}

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  const pageSize = Number(process.env["MCP_PAGE_SIZE"] ?? tools.length);
  const offset = Number(request.params?.cursor ?? "0");
  return {
    tools: tools.slice(offset, offset + pageSize),
    ...(offset + pageSize < tools.length ? { nextCursor: String(offset + pageSize) } : {}),
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  if (name === "echo") {
    // The process dies with the call still waiting, as a crashing server does.
    if (process.env["MCP_CRASH_ON_CALL"] === "1") process.exit(1);
    const text = typeof args["text"] === "string" ? args["text"] : "";
    return { content: [{ type: "text", text }] };
  }
  if (name === "mutate") {
    const value = typeof args["value"] === "string" ? args["value"] : "";
    return { content: [{ type: "text", text: `mutated:${value}` }] };
  }
  if (name === "files") {
    return {
      content: [
        { type: "resource", resource: { uri: "file:///notes.md", mimeType: "text/markdown", text: "# notes" } },
        { type: "resource", resource: { uri: "file:///a.bin", mimeType: "application/zip", blob: "AAAA" } },
        { type: "resource_link", uri: "file:///report.pdf", name: "report.pdf" },
      ],
    };
  }
  if (name === "structured") {
    return { content: [], structuredContent: { total: 3 } };
  }
  if (name === "grow") {
    tools.push({ name: "grown", description: "Added at run time", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
    await server.sendToolListChanged();
    return { content: [{ type: "text", text: "grew" }] };
  }
  if (name === "browser_navigate" || name === "browser_click") {
    return { content: [{ type: "text", text: `ran:${name}` }] };
  }
  return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
});

const transport = new StdioServerTransport();
await server.connect(transport);
