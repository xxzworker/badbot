import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession, type BotSession } from "./bot-session.js";

/** A local OpenAI-compatible endpoint that plays a fixed list of replies and records each request. */
function scriptedEndpoint(replies: Array<Record<string, unknown>>) {
  const bodies: Array<{ tools?: Array<{ function: { name: string } }>; messages?: unknown }> = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof bodies)[number]);
      const delta = replies[bodies.length - 1] ?? { content: "完成" };
      const finish = "tool_calls" in delta ? "tool_calls" : "stop";
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ delta: { role: "assistant", ...delta }, finish_reason: null }, { delta: {}, finish_reason: finish }]) {
        response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    });
  });
  return new Promise<{ url: string; bodies: typeof bodies; close(): void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/v1`, bodies, close: () => { server.closeAllConnections(); server.close(); } });
    });
  });
}

const toolCall = (name: string, args: unknown) => ({
  tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

let dataDir = "";
let session: BotSession | undefined;
afterEach(async () => {
  await session?.dispose();
  session = undefined;
  if (dataDir !== "") await rm(dataDir, { recursive: true, force: true });
  dataDir = "";
});

describe("pibot tools", () => {
  it("are all declared from the first request on, so the tool list never breaks the prompt cache", async () => {
    const endpoint = await scriptedEndpoint([toolCall("ssh", { command: "ls" })]);
    dataDir = await mkdtemp(join(tmpdir(), "pibot-tools-"));
    const ran: string[] = [];
    session = await createPiBotSession({
      botId: "b",
      dataDir,
      model: "custom/m",
      custom: { baseUrl: endpoint.url, modelId: "m" },
      getApiKey: () => "test-key-local",
      systemPrompt: "t",
      tools: [
        defineTool({
          name: "message_user",
          label: "message_user",
          description: "Progress note",
          parameters: Type.Object({}),
          async execute() {
            return { content: [{ type: "text" as const, text: "ok" }], details: undefined };
          },
        }),
        defineTool({
          name: "ssh",
          label: "ssh",
          description: "在配置的远程电脑上执行命令并返回输出。",
          parameters: Type.Object({ command: Type.String() }),
          async execute(_id, params) {
            ran.push(params.command);
            return { content: [{ type: "text" as const, text: "ok" }], details: undefined };
          },
        }),
      ],
    });
    await session.prompt("列一下");
    endpoint.close();
    const names = (index: number) => (endpoint.bodies[index]?.tools ?? []).map((t) => t.function.name).sort();
    expect(names(0)).toEqual(["message_user", "ssh"]);
    expect(names(1)).toEqual(names(0));
    expect(ran).toEqual(["ls"]);
  });
});

describe("deferred tools", () => {
  it("stay out of requests until tool_search loads them", async () => {
    const endpoint = await scriptedEndpoint([toolCall("tool_search", { query: "weather" }), toolCall("mcp__x__weather", { city: "上海" })]);
    dataDir = await mkdtemp(join(tmpdir(), "pibot-deferred-"));
    const calls: string[] = [];
    const tool = (name: string, description: string, deferred: boolean) =>
      defineTool({
        name,
        label: name,
        description,
        parameters: Type.Object({ city: Type.String() }),
        ...(deferred ? { exposure: "deferred" as const, namespace: { name: "mcp__x" } } : {}),
        async execute(_id, params) {
          calls.push(`${name}:${params.city}`);
          return { content: [{ type: "text" as const, text: "晴" }], details: undefined };
        },
      });
    session = await createPiBotSession({
      botId: "b",
      dataDir,
      model: "custom/m",
      custom: { baseUrl: endpoint.url, modelId: "m" },
      getApiKey: () => "test-key-local",
      systemPrompt: "t",
      tools: [tool("message_user", "Save a note", false), tool("mcp__x__weather", "Get the weather for a city", true)],
    });
    await session.prompt("上海天气");
    endpoint.close();

    const names = (index: number) => endpoint.bodies[index]?.tools?.map((t) => t.function.name) ?? [];
    expect(names(0)).toEqual(["message_user", "tool_search"]);
    expect(names(1)).toContain("mcp__x__weather");
    expect(calls).toEqual(["mcp__x__weather:上海"]);
  }, 30_000);
});
