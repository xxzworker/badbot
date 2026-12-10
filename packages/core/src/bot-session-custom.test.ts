import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession, type BotSession } from "./bot-session.js";
import { probeChatProvider } from "./provider-probe.js";
import { createShellToolDefinitions } from "./exec/shell-tools.js";

/**
 * The "custom" slot must reach the configured OpenAI-compatible endpoint.
 * Everything is local: the server below answers a streamed completion and the
 * API key is a literal that nothing validates. No network, no real keys.
 */

interface LocalEndpoint {
  url: string;
  requests: Array<{ path: string; authorization: string | undefined; body: string }>;
  close(): Promise<void>;
}

function startLocalEndpoint(): Promise<LocalEndpoint> {
  const requests: LocalEndpoint["requests"] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        path: request.url ?? "",
        authorization: request.headers.authorization,
        body,
      });
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const frames = [
        { delta: { role: "assistant", content: "你好，我是" }, finish_reason: null },
        { delta: { content: "本地模型" }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ];
      for (const frame of frames) {
        response.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 0,
            model: "local-model",
            choices: [{ index: 0, ...frame }],
          })}\n\n`,
        );
      }
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  return new Promise<LocalEndpoint>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("local endpoint failed to bind a port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}

let dataDir = "";
let session: BotSession | undefined;
let endpoint: LocalEndpoint | undefined;

afterEach(async () => {
  await session?.dispose();
  session = undefined;
  await endpoint?.close();
  endpoint = undefined;
  if (dataDir !== "") {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = "";
  }
});

describe("custom OpenAI-compatible slot", () => {
  it("probes the exact custom model without catalogue fallback", async () => {
    endpoint = await startLocalEndpoint();
    const result = await probeChatProvider({
      providerId: "custom",
      baseUrl: `${endpoint.url}/v1`,
      modelId: "vendor/qwen-plus",
      apiKey: "test-key-local",
    });

    expect(result.ok).toBe(true);
    expect(endpoint.requests[0]?.path).toBe("/v1/chat/completions");
    expect(endpoint.requests[0]?.authorization).toBe("Bearer test-key-local");
    expect(endpoint.requests[0]?.body).toContain('"model":"vendor/qwen-plus"');
  }, 30_000);

  it("streams a reply from the configured endpoint", async () => {
    endpoint = await startLocalEndpoint();
    dataDir = await mkdtemp(join(tmpdir(), "pibot-custom-"));
    session = await createPiBotSession({
      botId: "custom",
      dataDir,
      model: "custom/local-model",
      custom: { baseUrl: `${endpoint.url}/v1`, modelId: "local-model" },
      getApiKey: () => "test-key-local",
      systemPrompt: "你是测试机器人。",
    });

    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt("你好");

    expect(endpoint.requests).toHaveLength(1);
    const request = endpoint.requests[0];
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.authorization).toBe("Bearer test-key-local");
    expect(request?.body).toContain('"model":"local-model"');

    const reply = events.find(
      (event) => event.type === "message.end" && event.message.role === "assistant",
    );
    if (reply?.type !== "message.end") throw new Error("missing assistant message.end event");
    expect(reply.message.text).toContain("你好，我是本地模型");
  }, 30_000);

  it("refreshes a live runtime credential before the next turn", async () => {
    endpoint = await startLocalEndpoint();
    dataDir = await mkdtemp(join(tmpdir(), "pibot-custom-"));
    session = await createPiBotSession({
      botId: "custom",
      dataDir,
      model: "custom/local-model",
      custom: { baseUrl: `${endpoint.url}/v1`, modelId: "local-model" },
      getApiKey: () => undefined,
      systemPrompt: "你是测试机器人。",
    });

    await session.setProviderApiKey?.("custom", "replacement-key");
    await session.prompt("密钥已更新");

    expect(endpoint.requests[0]?.authorization).toBe("Bearer replacement-key");

    await session.removeProviderApiKey?.("custom");
    await expect(session.prompt("密钥已撤销")).rejects.toThrow("未配置模型 API 密钥");
    expect(endpoint.requests).toHaveLength(1);
  }, 30_000);

  it("keeps volatile sections in their own addendum after the fixed prompt", async () => {
    endpoint = await startLocalEndpoint();
    dataDir = await mkdtemp(join(tmpdir(), "pibot-custom-"));
    const open = (memory: string) =>
      createPiBotSession({
        botId: "custom",
        dataDir,
        model: "custom/local-model",
        custom: { baseUrl: `${endpoint?.url ?? ""}/v1`, modelId: "local-model" },
        getApiKey: () => "test-key-local",
        systemPrompt: "你是测试机器人，这是一段很长的固定人设。",
        volatileSections: [memory],
      });

    session = await open("记忆：喜欢猫");
    await session.prompt("第一句");
    await session.dispose();
    session = await open("记忆：喜欢狗");
    await session.prompt("第二句");

    // Chat-completions APIs take no mid-conversation system messages, so pi folds the update into the
    // leading prompt: the fixed part stays a byte-identical prefix and appears once.
    const second = endpoint.requests[1]?.body ?? "";
    expect(second.split("很长的固定人设").length - 1).toBe(1);
    expect(second).not.toContain("记忆：喜欢猫");
    expect(second).toContain("记忆：喜欢狗");
    expect(second.indexOf("<addendum>")).toBeLessThan(second.indexOf("记忆：喜欢狗"));
    expect(second.indexOf("很长的固定人设")).toBeLessThan(second.indexOf("<addendum>"));
  }, 30_000);

  it("keeps the system prompt fixed while memory and open work change", async () => {
    endpoint = await startLocalEndpoint();
    dataDir = await mkdtemp(join(tmpdir(), "pibot-custom-"));
    let memory = "记忆：喜欢猫";
    let openWork = "";
    session = await createPiBotSession({
      botId: "custom",
      dataDir,
      model: "custom/local-model",
      custom: { baseUrl: `${endpoint.url}/v1`, modelId: "local-model" },
      getApiKey: () => "test-key-local",
      systemPrompt: "你是测试机器人。",
      getVolatileSections: () => [memory],
      getOpenWork: () => openWork,
    });

    await session.prompt("第一句");
    memory = "记忆：喜欢狗";
    openWork = "进行中：编码任务（10:32 起）";
    await session.prompt("第二句");
    await session.prompt("第三句");
    openWork = "";
    await session.prompt("第四句");

    const bodies = endpoint.requests.map((request) => request.body);
    expect(bodies).toHaveLength(4);
    // Each request starts with the previous one's messages unchanged, so the provider cache holds.
    const messages = bodies.map((body) => JSON.stringify((JSON.parse(body) as { messages: unknown[] }).messages));
    for (let index = 1; index < messages.length; index += 1) {
      const previous = messages[index - 1] ?? "";
      expect(messages[index]?.startsWith(previous.slice(0, -1))).toBe(true);
    }
    expect(bodies[3]).toContain("记忆：喜欢猫");
    expect(bodies[3]).not.toContain("记忆：喜欢狗");
    // The open-work note goes in once when it appears and once when it clears.
    expect(bodies[1]).toContain("进行中：编码任务");
    expect(bodies[2]?.split("进行中：编码任务").length).toBe(2);
    expect(bodies[3]).toContain("进行中：无");
    expect(bodies[0]).not.toContain("进行中");
  }, 30_000);

  it("sends pi's tool guidelines only when the tools are registered", async () => {
    endpoint = await startLocalEndpoint();
    dataDir = await mkdtemp(join(tmpdir(), "pibot-custom-"));
    const open = (tools: ToolDefinition[]) =>
      createPiBotSession({
        botId: "custom",
        dataDir,
        model: "custom/local-model",
        custom: { baseUrl: `${endpoint?.url ?? ""}/v1`, modelId: "local-model" },
        getApiKey: () => "test-key-local",
        systemPrompt: "你是测试机器人。",
        tools,
      });

    session = await open([]);
    await session.prompt("聊天");
    await session.dispose();
    session = await open(createShellToolDefinitions({ botId: "custom", cwd: dataDir }));
    await session.prompt("改代码");

    expect(endpoint.requests[0]?.body ?? "").not.toContain("工具使用规则");
    const coding = endpoint.requests[1]?.body ?? "";
    expect(coding).toContain("工具使用规则");
    expect(coding).toContain("Use edit for targeted changes");
    expect(coding).toContain("Use bash for file operations like ls, rg, find");
  }, 30_000);
});
