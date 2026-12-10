import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import net from "node:net";
import type { BotView } from "@pibot/protocol";
import {
  bootstrapAuth,
  ChaosWs,
  chatHistory,
  isRecord,
  apiJson,
  makeTempDataDir,
  removeDir,
  startServer,
  waitFor,
  type ServerHandle,
} from "./harness.js";
import { startTcpCutProxy, type TcpCutProxy } from "./proxy.js";

describe("chaos: network faults", () => {
  let handle: ServerHandle | undefined;
  let dataDir: string | undefined;
  let proxy: TcpCutProxy | undefined;
  let clients: ChaosWs[] = [];
  let slowSockets: net.Socket[] = [];

  afterEach(async () => {
    for (const client of clients) client.close();
    clients = [];
    for (const socket of slowSockets) socket.destroy();
    slowSockets = [];
    await proxy?.close();
    proxy = undefined;
    await handle?.stop();
    handle = undefined;
    if (dataDir !== undefined) {
      await removeDir(dataDir);
      dataDir = undefined;
    }
  });

  it("reconnects through a cut TCP stream and recovers finished history", async () => {
    dataDir = await makeTempDataDir("ws-proxy");
    handle = await startServer({ dataDir });
    const { token } = await bootstrapAuth(handle.baseUrl);
    const target = new URL(handle.baseUrl);
    proxy = await startTcpCutProxy({ port: Number(target.port) });
    const proxyBase = `http://${proxy.host}:${String(proxy.port)}`;
    const ws = await ChaosWs.connect(proxyBase, token);
    clients.push(ws);
    const firstDelta = ws.waitForEvent("message.delta", (event) => event.textDelta !== "");
    expect((await ws.request({ type: "chat.send", botId: "main", text: "网络断线演示" })).type).toBe("ack");
    await firstDelta;
    proxy.cutNext();
    await waitFor(
      "proxy client disconnect",
      async () => {
        try {
          await ws.request({ type: "bots.list" }, 500);
          return undefined;
        } catch {
          return true;
        }
      },
      5_000,
      100,
    );

    const reconnected = await ChaosWs.connect(proxyBase, token);
    clients.push(reconnected);
    const history = await waitFor(
      "finished reply after reconnect",
      async () => {
        const current = await chatHistory(reconnected, "main");
        return current.messages.some((message) => message.role === "assistant") ? current : undefined;
      },
      20_000,
    );
    expect(history.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    const idle = await waitFor(
      "idle bot after reconnect",
      async () => {
        const result = await reconnected.request({ type: "bots.list" });
        if (result.type !== "bots.list") return undefined;
        const main: BotView | undefined = result.bots.find((bot) => bot.id === "main");
        return main?.state === "idle" ? main : undefined;
      },
      20_000,
    );
    expect(idle.state).toBe("idle");
  }, 45_000);

  it("returns to idle and accepts the next message when the provider stream is cut", async () => {
    dataDir = await makeTempDataDir("provider-proxy");
    handle = await startServer({ dataDir });
    const { token } = await bootstrapAuth(handle.baseUrl);
    let cutOnce = false;
    let provider: Server | undefined;
    provider = createServer((request, response) => {
      request.resume();
      request.once("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        response.write('data: {"id":"cut","object":"chat.completion.chunk","created":0,"model":"local-model","choices":[{"index":0,"delta":{"role":"assistant","content":"第一段"},"finish_reason":null}]}\n\n');
        if (!cutOnce) {
          cutOnce = true;
          setTimeout(() => {
            proxy?.cutNext();
            response.write('data: {"id":"cut","object":"chat.completion.chunk","created":0,"model":"local-model","choices":[{"index":0,"delta":{"content":"第二段"},"finish_reason":null}]}\n\n');
            response.end();
          }, 20);
          return;
        }
        response.write('data: {"id":"cut","object":"chat.completion.chunk","created":0,"model":"local-model","choices":[{"index":0,"delta":{"content":"完整回复"},"finish_reason":null}]}\n\n');
        response.write("data: [DONE]\n\n");
        response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      provider?.once("error", reject);
      provider?.listen(0, "127.0.0.1", resolve);
    });
    const address = provider.address();
    if (address === null || typeof address === "string") throw new Error("provider did not bind");
    proxy = await startTcpCutProxy({ port: address.port });
    const baseUrl = `http://${proxy.host}:${String(proxy.port)}/v1`;
    await apiJson(handle.baseUrl, token, "/api/v1/settings/providers/custom", {
      method: "PUT",
      body: JSON.stringify({ baseUrl, model: "local-model", apiKey: "cut" }),
    });
    await apiJson(handle.baseUrl, token, "/api/v1/bots/main", {
      method: "PATCH",
      body: JSON.stringify({ model: "custom/local-model" }),
    });
    let ws = await ChaosWs.connect(handle.baseUrl, token);
    clients.push(ws);
    expect((await ws.request({ type: "chat.send", botId: "main", text: "测试供应商断流" })).type).toBe("ack");
    await waitFor(
      "provider cut turn idle",
      async () => {
        const result = await ws.request({ type: "bots.list" });
        if (result.type !== "bots.list") return undefined;
        const main = result.bots.find((bot) => bot.id === "main");
        return main?.state === "idle" ? main : undefined;
      },
      20_000,
    );
    const failed = await chatHistory(ws, "main");
    const visibleFailure = ws.received.some(
      (event) =>
        (event.type === "message.start" || event.type === "message.end") &&
        event.message.role === "system",
    );
    expect(visibleFailure || failed.messages.some((message) => message.text.includes("第一段"))).toBe(true);
    ws.close();
    await handle.stop();
    handle = await startServer({ dataDir });
    ws = await ChaosWs.connect(handle.baseUrl, token);
    clients.push(ws);

    expect((await ws.request({ type: "chat.send", botId: "main", text: "恢复" })).type).toBe("ack");
    const recovered = await waitFor(
      "provider recovers on next message",
      async () => {
        const history = await chatHistory(ws, "main");
        return history.messages.some((message) => message.text.includes("恢复")) ? history : undefined;
      },
      20_000,
    );
    expect(recovered.messages.some((message) => message.role === "assistant" && message.text.includes("完整回复"))).toBe(true);
    await new Promise<void>((resolve) => provider?.close(() => resolve()));
    provider = undefined;
  }, 45_000);

  it("drops a non-reading websocket while keeping another client healthy", async () => {
    dataDir = await makeTempDataDir("slow-consumer");
    // Keep the test independent of Linux's multi-megabyte TCP autotuning: the
    // test-only threshold is below the total burst, while the healthy client
    // continues reading and therefore never accumulates the threshold.
    handle = await startServer({ dataDir, env: { PIBOT_WS_SLOW_CONSUMER_BYTES: String(256 * 1024) } });
    const { token } = await bootstrapAuth(handle.baseUrl);
    const slow = await openPausedWebSocket(handle.port, token);
    slowSockets.push(slow);
    const healthy = await ChaosWs.connect(handle.baseUrl, token);
    clients.push(healthy);

    // The padded user message fills the paused socket, which never reads, while
    // the fake model answers "运行" with a short tool turn: a real reply to the
    // padding would stream thousands of deltas and burst the reading socket over
    // the drop threshold too, which is not what this test is about.
    for (let index = 0; index < 20; index += 1) {
      const text = `运行 · 慢客户端-${String(index)}-${"x".repeat(80_000)}`;
      expect((await healthy.request({ type: "chat.send", botId: "main", text })).type).toBe("ack");
      await healthy.waitForEvent(
        "message.start",
        (event) => event.message.role === "user" && event.message.text === text,
        5_000,
      );
    }
    const health = await waitFor(
      "slow-consumer drop",
      async () => {
        const response = await fetch(`${handle?.baseUrl}/healthz`);
        const body: unknown = await response.json();
        if (!isRecord(body) || typeof body["slowConsumerDrops"] !== "number") return undefined;
        return body["slowConsumerDrops"] > 0 ? body : undefined;
      },
      20_000,
    );
    expect(health["ok"]).toBe(true);
    expect((await healthy.request({ type: "bots.list" })).type).toBe("bots.list");
    slow.destroy();
  }, 45_000);
});

async function openPausedWebSocket(port: number, token: string): Promise<net.Socket> {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const key = randomBytes(16).toString("base64");
  socket.write(
    `GET /ws?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${String(port)}\r\n` +
      "Connection: Upgrade\r\n" +
      "Upgrade: websocket\r\n" +
      `Sec-WebSocket-Key: ${key}\r\n` +
      "Sec-WebSocket-Version: 13\r\n\r\n",
  );
  await new Promise<void>((resolve, reject) => {
    let response = "";
    const onData = (chunk: Buffer): void => {
      response += chunk.toString("latin1");
      if (!response.includes("\r\n\r\n")) return;
      socket.off("data", onData);
      if (!response.startsWith("HTTP/1.1 101")) {
        reject(new Error(`websocket handshake failed: ${response.split("\r\n")[0] ?? response}`));
        return;
      }
      socket.pause();
      resolve();
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
  return socket;
}
