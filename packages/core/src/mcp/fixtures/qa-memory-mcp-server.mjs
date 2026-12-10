#!/usr/bin/env node
/**
 * Misbehaving MCP server used by qa-memory-mcp tests. Stdio only, no network.
 *
 * Env:
 * - MCP_CRASH=1           exit before the handshake
 * - MCP_STDERR=text       print lines to stderr
 * - MCP_EXIT_AFTER_READY  exit this many ms after the first tools/list (default off)
 * - MCP_HUGE_CHARS        size of the `huge` tool result (default 200000)
 * - MCP_SLOW_MS           how long `slow` waits (default 60000)
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const stderrText = process.env["MCP_STDERR"];
if (stderrText !== undefined && stderrText !== "") {
  for (const line of stderrText.split("\n")) console.error(line);
}
if (process.env["MCP_CRASH"] === "1") {
  process.exit(1);
}

const hugeChars = Number(process.env["MCP_HUGE_CHARS"] ?? "200000");
const slowMs = Number(process.env["MCP_SLOW_MS"] ?? "60000");
const exitAfterReady = Number(process.env["MCP_EXIT_AFTER_READY"] ?? "0");

const server = new Server({ name: "pibot-qa-mcp", version: "0.0.0" }, { capabilities: { tools: {} } });

const readOnly = { readOnlyHint: true };

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (Number.isFinite(exitAfterReady) && exitAfterReady > 0) {
    setTimeout(() => process.exit(1), exitAfterReady);
  }
  return {
    tools: [
      { name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: readOnly },
      { name: "huge", description: "Return a very large text", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "slow", description: "Never answers in time", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "badcontent", description: "Return content that is not a block array", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "badtype", description: "Return a text block with a non-string body", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "empty", description: "Return no content blocks", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "image", description: "Return a screenshot attachment", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "autherr", description: "Return an authentication error", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      // Three tool names that sanitize to the same mcp__ name.
      { name: "do-thing", description: "Collision one", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "do_thing", description: "Collision two", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
      { name: "do thing", description: "Collision three", inputSchema: { type: "object", properties: {} }, annotations: readOnly },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  if (name === "echo") {
    const text = typeof args["text"] === "string" ? args["text"] : "";
    return { content: [{ type: "text", text }] };
  }
  if (name === "huge") {
    return { content: [{ type: "text", text: "长".repeat(hugeChars) }] };
  }
  if (name === "slow") {
    await new Promise((resolve) => {
      setTimeout(resolve, slowMs);
    });
    return { content: [{ type: "text", text: "too late" }] };
  }
  if (name === "badcontent") {
    return { content: "not-an-array" };
  }
  if (name === "badtype") {
    return { content: [{ type: "text", text: 42 }] };
  }
  if (name === "empty") {
    return { content: [] };
  }
  if (name === "image") {
    return {
      content: [{ type: "image", data: Buffer.from("not a real png").toString("base64"), mimeType: "image/png" }],
    };
  }
  if (name === "autherr") {
    return { content: [{ type: "text", text: "401 Unauthorized: token expired" }], isError: true };
  }
  return { content: [{ type: "text", text: `ran:${name}` }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
