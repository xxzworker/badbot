import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachBotSession, createPiBotSession, registerFakeProvider, type PiSessionLike } from "@pibot/core";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildProviderTestRequest, providerNotReadyMessage } from "./providers.js";

/**
 * Provider conformance against a local OpenAI-compatible HTTP server.
 * No real network, no API keys: the "key" is a literal that the local server ignores.
 *
 * Known defect (pinned below): createPiBotSession() cannot drive the "custom"
 * model slot because pi's ModelRuntime has no provider named "custom", so the
 * turn fails with "No API key found for custom" before any HTTP request.
 */

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: string;
}

interface LocalProvider {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

function startLocalProvider(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<LocalProvider> {
  return new Promise<LocalProvider>((resolvePromise, reject) => {
    const requests: RecordedRequest[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({
          method: request.method ?? "",
          path: request.url ?? "",
          authorization: request.headers.authorization,
          body,
        });
        handler(request, response, body);
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("local provider failed to bind a port"));
        return;
      }
      resolvePromise({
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

const tempDirs: string[] = [];

async function makeDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pibot-conformance-"));
  tempDirs.push(dir);
  return dir;
}

beforeAll(() => {
  registerFakeProvider();
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

type PiListener = Parameters<PiSessionLike["subscribe"]>[0];
type PiEvent = Parameters<PiListener>[0];

/**
 * Minimal pi-session stand-in that performs a real POST to the local provider.
 * The primary model ("custom/local-model") gets the server's 500; the fallback
 * model simply returns. This exercises attachBotSession's retry/event contract
 * with a real HTTP failure, without pi's own provider registry.
 */
class HttpProbeSession implements PiSessionLike {
  readonly attempts: Array<{ model: string; status?: number }> = [];
  readonly modelSwitches: string[] = [];
  isStreaming = false;
  autoRetryEnabled = true;
  model: string;
  private readonly listeners = new Set<(event: PiEvent) => void>();

  constructor(
    private readonly baseUrl: string,
    initialModel: string,
  ) {
    this.model = initialModel;
  }

  setAutoRetryEnabled(enabled: boolean): void {
    this.autoRetryEnabled = enabled;
  }

  async prompt(text: string): Promise<void> {
    if (this.model !== "custom/local-model") {
      this.attempts.push({ model: this.model });
      return;
    }
    const response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-conformance-key" },
      body: JSON.stringify({ model: "local-model", messages: [{ role: "user", content: text }] }),
    });
    this.attempts.push({ model: this.model, status: response.status });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    }
  }

  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async abort(): Promise<void> {}
  async compact(): Promise<unknown> {
    return undefined;
  }
  getContextUsage(): undefined {
    return undefined;
  }
  subscribe(listener: (event: PiEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  dispose(): void {}
}

describe("provider conformance: custom OpenAI-compatible endpoint", () => {
  it("tests /models successfully against a local server and sends the bearer key", async () => {
    const local = await startLocalProvider((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "local-model" }] }));
    });
    try {
      const built = buildProviderTestRequest("custom", {
        baseUrl: `${local.url}/v1/`,
        apiKey: "test-conformance-key",
      });
      expect(built.ok).toBe(true);
      if (!built.ok) throw new Error(built.message);

      expect(built.request.method).toBe("GET");
      expect(built.request.url).toBe(`${local.url}/v1/models`);

      const response = await fetch(built.request.url, {
        method: built.request.method,
        headers: built.request.headers,
      });
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(body).toEqual({ object: "list", data: [{ id: "local-model" }] });

      expect(local.requests).toHaveLength(1);
      expect(local.requests[0]?.path).toBe("/v1/models");
      expect(local.requests[0]?.authorization).toBe("Bearer test-conformance-key");
    } finally {
      await local.close();
    }
  }, 30_000);

  it("retries a primary HTTP 500 once, then emits model.fallback once and answers with the fallback", async () => {
    const local = await startLocalProvider((_request, response) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "upstream exploded", type: "server_error" } }));
    });
    const probe = new HttpProbeSession(local.url, "custom/local-model");
    const events: ServerEvent[] = [];
    const session = attachBotSession({
      botId: "conformance",
      session: probe,
      model: "custom/local-model",
      fallbackModel: "fake/echo",
      setModel: async (modelId) => {
        probe.modelSwitches.push(modelId);
        probe.model = modelId;
      },
    });
    session.subscribe((event) => events.push(event));
    try {
      await session.prompt("你好");
    } finally {
      await session.dispose();
      await local.close();
    }

    const posts = local.requests.filter(
      (request) => request.method === "POST" && request.path === "/v1/chat/completions",
    );
    // A transient 500 gets one retry on the primary before the fallback.
    expect(posts).toHaveLength(2);
    expect(posts[0]?.authorization).toBe("Bearer test-conformance-key");
    expect(posts[0]?.body).toContain('"model":"local-model"');

    expect(probe.attempts).toEqual([
      { model: "custom/local-model", status: 500 },
      { model: "custom/local-model", status: 500 },
      { model: "fake/echo" },
    ]);
    // One-shot fallback: switch to the fallback, then restore the configured model.
    expect(probe.modelSwitches).toEqual(["fake/echo", "custom/local-model"]);

    const fallbacks = events.filter((event) => event.type === "model.fallback");
    expect(fallbacks).toHaveLength(1);
    const fallback = fallbacks[0];
    if (fallback?.type !== "model.fallback") throw new Error("missing model.fallback event");
    expect(fallback.from).toBe("custom/local-model");
    expect(fallback.to).toBe("fake/echo");
    expect(fallback.reason).toBe("模型服务暂时不可用，请稍后重试。");
  }, 30_000);

  it("reports Chinese errors before any request when settings are incomplete", () => {
    // Chat providers answer through pi's probe, so no request is built for them here.
    expect(buildProviderTestRequest("deepseek", {})).toEqual({
      ok: false,
      message: "对话模型请用「测试」按钮检查",
    });
    expect(providerNotReadyMessage("deepseek")).toBe(
      "DeepSeek 未配置 API 密钥，请到「设置 → 模型与密钥」填写。",
    );

    expect(buildProviderTestRequest("custom", {})).toEqual({ ok: false, message: "未配置接口地址" });
    expect(providerNotReadyMessage("custom")).toBe(
      "自定义 (OpenAI 兼容) 未就绪，请到「设置 → 模型与密钥」填写密钥或接口地址。",
    );

    expect(buildProviderTestRequest("image", { apiKey: "test-conformance-key" })).toEqual({
      ok: false,
      message: "未配置接口地址",
    });

    const ready = buildProviderTestRequest("custom", { baseUrl: "http://127.0.0.1:9/v1" });
    expect(ready.ok).toBe(true);
    if (ready.ok) {
      expect(ready.request.headers["authorization"]).toBeUndefined();
    }
  });

  it("streams a reply from the configured custom slot", async () => {
    const local = await startLocalProvider((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const frames = [
        { delta: { role: "assistant", content: "你好，我是" }, finish_reason: null },
        { delta: { content: "本地模型" }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ];
      for (const frame of frames) {
        response.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-conformance",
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
    const dataDir = await makeDataDir();
    const events: ServerEvent[] = [];
    const session = await createPiBotSession({
      botId: "conformance",
      dataDir,
      model: "custom/local-model",
      custom: { baseUrl: `${local.url}/v1`, modelId: "local-model" },
      fallbackModel: "fake/echo",
      getApiKey: () => "test-conformance-key",
      systemPrompt: "你是测试机器人。",
    });
    session.subscribe((event) => events.push(event));
    try {
      await session.prompt("你好");
    } finally {
      await session.dispose();
      await local.close();
    }

    const posts = local.requests.filter(
      (request) => request.method === "POST" && request.path === "/v1/chat/completions",
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.authorization).toBe("Bearer test-conformance-key");
    expect(posts[0]?.body).toContain('"model":"local-model"');
    expect(events.some((event) => event.type === "model.fallback")).toBe(false);

    const reply = events.find(
      (event) => event.type === "message.end" && event.message.role === "assistant",
    );
    if (reply?.type !== "message.end") throw new Error("missing assistant message.end event");
    expect(reply.message.text).toContain("你好，我是本地模型");
  }, 60_000);
});
