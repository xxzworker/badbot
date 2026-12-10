import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestFrame, ServerEvent, ServerFrame } from "@pibot/protocol";
import { WebSocket, type RawData } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { CardsRepo, createRequestSecretGate, migrate, openDb } from "@pibot/core";
import { createPibotServer, requestLogFields, type PibotServer } from "./server.js";
import { FileSecretsStore } from "./secrets.js";
import { DEFAULT_BOT } from "./config.js";
import type { DecideInbound, HistoryPage, SessionPoolLike } from "./contracts.js";

const decideInbound: DecideInbound = () => ({ action: "prompt", reason: "idle" });

const HISTORY: HistoryPage = { messages: [], tools: [], hasMore: false };

interface TestClient {
  request(req: RequestFrame["req"]): Promise<ServerFrame>;
  next(predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame>;
  close(): void;
}

function connect(url: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const frames: ServerFrame[] = [];
    const waiters: Array<{
      predicate: (frame: ServerFrame) => boolean;
      resolve: (frame: ServerFrame) => void;
    }> = [];
    let counter = 0;
    socket.on("message", (data: RawData) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      const index = waiters.findIndex((waiter) => waiter.predicate(frame));
      if (index >= 0) {
        const waiter = waiters.splice(index, 1)[0];
        waiter?.resolve(frame);
      } else {
        frames.push(frame);
      }
    });
    const next = (predicate: (frame: ServerFrame) => boolean): Promise<ServerFrame> => {
      const index = frames.findIndex(predicate);
      if (index >= 0) {
        const frame = frames.splice(index, 1)[0];
        if (frame !== undefined) return Promise.resolve(frame);
      }
      return new Promise((resolveNext, rejectNext) => {
        const timer = setTimeout(() => rejectNext(new Error("timed out waiting for frame")), 5_000);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolveNext(frame);
          },
        });
      });
    };
    const request = async (req: RequestFrame["req"]): Promise<ServerFrame> => {
      counter += 1;
      const id = `sec-${counter}`;
      socket.send(JSON.stringify({ id, req } satisfies RequestFrame));
      return next((frame) => frame.kind === "res" && frame.id === id);
    };
    socket.once("open", () => resolve({ request, next, close: () => socket.close() }));
    socket.once("error", reject);
  });
}

function isEvent(type: ServerEvent["type"]): (frame: ServerFrame) => boolean {
  return (frame): frame is Extract<ServerFrame, { kind: "ev" }> =>
    frame.kind === "ev" && frame.event.type === type;
}

let currentDir: string | undefined;
let currentServer: PibotServer | undefined;

afterEach(async () => {
  if (currentServer !== undefined) {
    await currentServer.close();
    currentServer = undefined;
  }
  if (currentDir !== undefined) {
    rmSync(currentDir, { recursive: true, force: true });
    currentDir = undefined;
  }
});

function memoryCardsRepo(): CardsRepo {
  const db = openDb(":memory:");
  migrate(db);
  return new CardsRepo(db);
}

describe("Secret request card via WebSocket server", () => {
  it("keeps a failed secret save open and acknowledges a successful retry", async () => {
    currentDir = mkdtempSync(join(tmpdir(), "pibot-secret-retry-"));
    const secrets = new FileSecretsStore(join(currentDir, "secrets.json"), {});
    const events: ServerEvent[] = [];
    let attempts = 0;
    const secretGate = createRequestSecretGate({
      repo: memoryCardsRepo(),
      onEvent: (event) => { events.push(event); },
      onSaveSecret: (keyName, value) => {
        if (attempts++ === 0) throw new Error("write failed at /srv/private/secrets.json");
        secrets.setSecret(keyName, value);
      },
    });
    const server = await createPibotServer({
      pool: {
        get: () => undefined,
        getOrCreate: async () => { throw new Error("not implemented"); },
        subscribe: () => () => {},
        dispose: async () => {},
        disposeAll: async () => {},
      },
      bots: [DEFAULT_BOT], dataDir: currentDir, decideInbound, readHistory: () => HISTORY,
      logger: false, secretGate, secrets,
    });
    currentServer = server;
    const url = await server.listen({ port: 0 });
    const client = await connect(url.replace(/^http/, "ws") + "/ws");
    secretGate.open({ botId: "main", secretId: "retry", keyName: "PASSWORD" });
    const request = { type: "secret.respond", secretId: "retry", decision: "provided", value: " pass " } as const;
    expect(await client.request(request)).toMatchObject({
      kind: "res", ok: false, error: { code: "internal", message: "服务器内部错误，请稍后重试" },
    });
    expect(secretGate.card("retry")?.status).toBe("open");
    expect(events.filter((event) => event.type === "secret.resolved")).toHaveLength(0);
    expect(await client.request(request)).toMatchObject({ kind: "res", ok: true, result: { type: "ack" } });
    expect(secrets.getSecret("PASSWORD")).toBe(" pass ");
    expect(secretGate.card("retry")?.status).toBe("provided");
    expect(JSON.stringify(events)).not.toContain(" pass ");
    client.close();
  });

  it("writes submitted secret to secrets store and never exposes secret in events or transcript", async () => {
    currentDir = mkdtempSync(join(tmpdir(), "pibot-secret-test-"));
    const secretsFile = join(currentDir, "secrets.json");
    const secrets = new FileSecretsStore(secretsFile, {});

    const emittedEvents: ServerEvent[] = [];
    let serverInstance: PibotServer | undefined;

    const secretGate = createRequestSecretGate({
      repo: memoryCardsRepo(),
      onEvent: (event) => {
        emittedEvents.push(event);
        serverInstance?.broadcast(event);
      },
      onSaveSecret: (keyName, value) => {
        secrets.setSecret(keyName, value);
      },
    });

    const pool: SessionPoolLike = {
      get: () => undefined,
      getOrCreate: async () => {
        throw new Error("not implemented");
      },
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    };

    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: currentDir ?? "",
      decideInbound,
      readHistory: () => HISTORY,
      logger: false,
      secretGate,
      secrets,
    });
    serverInstance = server;
    currentServer = server;

    const baseUrl = await server.listen({ port: 0 });
    const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws";
    const client = await connect(wsUrl);

    // Bot requests a secret
    const fakeKeyName = "MOCK_SERVICE_API_KEY";
    const fakeSecretValue = " \t super-secret-mock-token-xyz-987654321 \n ";

    secretGate.open({
      botId: "main",
      secretId: "sec-req-1",
      keyName: fakeKeyName,
      reason: "用于测试密钥卡片",
    });

    // Client receives secret.request event
    const reqFrame = await client.next(isEvent("secret.request"));
    if (reqFrame.kind !== "ev" || reqFrame.event.type !== "secret.request") {
      throw new Error("expected secret.request event");
    }
    expect(reqFrame.event.secretId).toBe("sec-req-1");
    expect(reqFrame.event.keyName).toBe(fakeKeyName);
    expect(reqFrame.event.reason).toBe("用于测试密钥卡片");

    // Client responds with secret.respond
    const res = await client.request({
      type: "secret.respond",
      secretId: "sec-req-1",
      decision: "provided",
      value: fakeSecretValue,
    });
    expect(res).toMatchObject({
      kind: "res",
      ok: true,
      result: { type: "ack" },
    });

    // The card is settled; its tool returned long ago, when the card went up.
    expect(secretGate.card("sec-req-1")?.status).toBe("provided");

    // Client receives secret.resolved event
    const resFrame = await client.next(isEvent("secret.resolved"));
    if (resFrame.kind !== "ev" || resFrame.event.type !== "secret.resolved") {
      throw new Error("expected secret.resolved event");
    }
    expect(resFrame.event.secretId).toBe("sec-req-1");
    expect(resFrame.event.decision).toBe("provided");

    // Secret is safely stored in FileSecretsStore
    expect(secrets.getSecret(fakeKeyName)).toBe(fakeSecretValue);

    // CRITICAL: assert fake secret NEVER appears in any emitted ServerEvents
    const serializedEvents = JSON.stringify(emittedEvents);
    expect(serializedEvents.includes(fakeSecretValue)).toBe(false);
    expect(JSON.stringify(requestLogFields({
      method: "GET",
      url: `/ws?secret=${encodeURIComponent(fakeSecretValue)}`,
    }))).not.toContain(fakeSecretValue);

    client.close();
  });

  it("handles user cancellation without saving anything", async () => {
    currentDir = mkdtempSync(join(tmpdir(), "pibot-secret-test-"));
    const secrets = new FileSecretsStore(join(currentDir, "secrets.json"), {});

    let serverInstance: PibotServer | undefined;
    const secretGate = createRequestSecretGate({
      repo: memoryCardsRepo(),
      onEvent: (event) => serverInstance?.broadcast(event),
      onSaveSecret: (keyName, value) => {
        secrets.setSecret(keyName, value);
      },
    });

    const pool: SessionPoolLike = {
      get: () => undefined,
      getOrCreate: async () => {
        throw new Error("not implemented");
      },
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    };

    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: currentDir ?? "",
      decideInbound,
      readHistory: () => HISTORY,
      logger: false,
      secretGate,
      secrets,
    });
    serverInstance = server;
    currentServer = server;

    const baseUrl = await server.listen({ port: 0 });
    const client = await connect(baseUrl.replace(/^http/, "ws") + "/ws");

    secretGate.open({
      botId: "main",
      secretId: "sec-req-2",
      keyName: "CANCEL_KEY",
    });

    await client.next(isEvent("secret.request"));

    const res = await client.request({
      type: "secret.respond",
      secretId: "sec-req-2",
      decision: "cancelled",
    });
    expect(res).toMatchObject({
      kind: "res",
      ok: true,
      result: { type: "ack" },
    });

    expect(secretGate.card("sec-req-2")?.status).toBe("cancelled");
    expect(secrets.getSecret("CANCEL_KEY")).toBeUndefined();

    client.close();
  });

  it("rejects invalid secret.respond requests", async () => {
    currentDir = mkdtempSync(join(tmpdir(), "pibot-secret-test-"));
    const secrets = new FileSecretsStore(join(currentDir, "secrets.json"), {});

    const secretGate = createRequestSecretGate({
      repo: memoryCardsRepo(),
      onSaveSecret: (keyName, value) => {
        secrets.setSecret(keyName, value);
      },
    });

    const pool: SessionPoolLike = {
      get: () => undefined,
      getOrCreate: async () => {
        throw new Error("not implemented");
      },
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    };

    const server = await createPibotServer({
      pool,
      bots: [DEFAULT_BOT],
      dataDir: currentDir ?? "",
      decideInbound,
      readHistory: () => HISTORY,
      logger: false,
      secretGate,
      secrets,
    });
    currentServer = server;

    const baseUrl = await server.listen({ port: 0 });
    const client = await connect(baseUrl.replace(/^http/, "ws") + "/ws");

    // Missing secretId
    const res1 = await client.request({
      type: "secret.respond",
    } as unknown as RequestFrame["req"]);
    expect(res1).toMatchObject({
      kind: "res",
      ok: false,
      error: { code: "bad_request" },
    });

    // Providing empty secret value
    const res2 = await client.request({
      type: "secret.respond",
      secretId: "unknown-id",
      decision: "provided",
      value: "   ",
    });
    expect(res2).toMatchObject({
      kind: "res",
      ok: false,
      error: { code: "bad_request" },
    });

    // Non-existent secretId
    const res3 = await client.request({
      type: "secret.respond",
      secretId: "unknown-id",
      decision: "provided",
      value: "my-val",
    });
    expect(res3).toMatchObject({
      kind: "res",
      ok: false,
      error: { code: "not_found" },
    });

    client.close();
  });
});
