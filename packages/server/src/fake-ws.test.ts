import type { DatabaseSync } from "node:sqlite";
import * as core from "@pibot/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelOption, ServerEvent, ServerFrame } from "@pibot/protocol";
import { API_BASE, SESSION_COOKIE } from "@pibot/protocol";
import { WebSocket, type RawData } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { FileSecretsStore } from "./secrets.js";
import { createPibotServer, type PibotServer } from "./server.js";
import type {
  AppStoreLike,
  BotRuntimeLike,
  BotSessionLike,
  BusyState,
  SessionPoolLike,
} from "./contracts.js";

class SingleSessionPool implements SessionPoolLike {
  private readonly runtime: BotRuntimeLike;
  private readonly listeners = new Set<(botId: string, event: ServerEvent) => void>();
  private unsubscribeSession: (() => void) | undefined;

  constructor(session: BotSessionLike) {
    this.runtime = {
      botId: session.botId,
      session,
      busyState: (): BusyState => ({ running: session.isRunning, activeJobs: 0, compacting: false }),
    };
    this.unsubscribeSession = session.subscribe((event) => {
      for (const listener of this.listeners) listener(session.botId, event);
    });
  }

  get(botId: string): BotRuntimeLike | undefined {
    return botId === this.runtime.botId ? this.runtime : undefined;
  }

  async getOrCreate(botId: string): Promise<BotRuntimeLike> {
    if (botId !== this.runtime.botId) throw new Error(`unknown bot: ${botId}`);
    return this.runtime;
  }

  subscribe(listener: (botId: string, event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(_botId: string): Promise<void> {
    await this.runtime.session.dispose();
  }

  async disposeAll(): Promise<void> {
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    await this.runtime.session.dispose();
  }
}

const dataDirs: string[] = [];
const servers: PibotServer[] = [];

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const line = Array.isArray(raw) ? String(raw[0]) : String(raw ?? "");
  const prefix = `${SESSION_COOKIE}=`;
  const start = line.indexOf(prefix);
  if (start < 0) throw new Error("session cookie missing");
  const end = line.indexOf(";", start);
  return decodeURIComponent(line.slice(start + prefix.length, end < 0 ? line.length : end));
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
});

describe("fake model server integration", () => {
  it("streams a WS turn and accumulates its usage row", async () => {
    core.registerFakeProvider();
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-fake-ws-"));
    dataDirs.push(dataDir);
    const db = core.openDb(core.databasePath(dataDir));
    core.migrate(db);
    const store: AppStoreLike = {
      owner: new core.OwnerRepo(db),
      sessions: new core.AuthSessionsRepo(db),
      tokens: new core.ApiTokensRepo(db),
      bots: new core.BotsRepo(db),
      settings: new core.SettingsRepo(db),
      usage: new core.UsageRepo(db),
    };
    store.bots.seedDefault?.(Date.now(), "fake/echo");
    const session = await core.createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      onUsage: (usage) => {
        store.usage.add({ date: core.localDateOf(Date.now()), ...usage });
      },
    });
    const pool = new SingleSessionPool(session);
    const server = await createPibotServer({
      pool,
      bots: [{ id: "main", name: "管家" }],
      dataDir,
      decideInbound: (_input, state) =>
        state.running ? { action: "steer", reason: "busy" } : { action: "prompt", reason: "idle" },
      readHistory: () => ({ messages: [], tools: [], hasMore: false }),
      store,
      secrets: new FileSecretsStore(core.secretsPath(dataDir), {}),
      listModels: core.listChatModels,
      defaultModel: "fake/echo",
    });
    servers.push(server);

    const setup = await server.app.inject({
      method: "POST",
      url: `${API_BASE}/auth/setup`,
      payload: { password: "correcthorse", displayName: "测试用户" },
    });
    expect(setup.statusCode).toBe(200);
    const cookie = cookieOf(setup);
    const models = await server.app.inject({
      method: "GET",
      url: `${API_BASE}/models`,
      headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    const modelRows = models.json() as { models: Array<{ id: string }> };
    expect(modelRows.models.some((model) => model.id === "fake/echo")).toBe(true);

    const url = `${await server.listen()}/ws`;
    const events: ServerEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url, { headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } });
      const timer = setTimeout(() => reject(new Error("fake WS turn timed out")), 5_000);
      socket.on("open", () => {
        socket.send(JSON.stringify({ id: "fake-chat", req: { type: "chat.send", botId: "main", text: "你好" } }));
      });
      socket.on("message", (data: RawData) => {
        const frame = JSON.parse(data.toString()) as ServerFrame;
        if (frame.kind !== "ev") return;
        events.push(frame.event);
        if (
          frame.event.type === "turn.state" &&
          frame.event.state === "idle" &&
          events.some((event) => event.type === "message.end" && event.message.role === "assistant")
        ) {
          clearTimeout(timer);
          socket.close();
          resolve();
        }
      });
      socket.on("error", reject);
    });

    expect(events.some((event) => event.type === "message.start")).toBe(true);
    expect(events.some((event) => event.type === "message.delta")).toBe(true);
    expect(events.some((event) => event.type === "message.end")).toBe(true);
    const usage = store.usage.listSince(core.localDateOf(Date.now()));
    expect(usage).toHaveLength(1);
    expect(usage[0]?.outputTokens).toBeGreaterThan(0);
    await pool.disposeAll();
    db.close();
  });
});
