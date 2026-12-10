import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { OpenHandover } from "@pibot/core";
import { createBrowserHandoverGate } from "@pibot/core";
import { API_BASE, BROWSER_SCREEN_PATH, BROWSER_SCREEN_VNC_PATH } from "@pibot/protocol";
import type { BrowserDisplay } from "./browser-display.js";
import { registerBrowserScreenRoutes, SCREEN_CLOSED_HANDED_BACK, SCREEN_CLOSED_NO_SCREEN } from "./routes-browser.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A VNC server stand-in: greets with its mode, then echoes what the owner sends, tagged. */
async function fakeVnc(path: string, mode: string, closes?: Array<Promise<void>>): Promise<Server> {
  const server = createServer((socket) => {
    closes?.push(new Promise<void>((done) => socket.once("close", () => done())));
    socket.on("error", () => undefined);
    socket.write(`${mode}:hello`);
    socket.on("data", (data) => socket.write(`${mode}:${data.toString()}`));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return server;
}

async function harness(options: { screen?: boolean; owner?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pibot-screen-route-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const controlCloses: Array<Promise<void>> = [];
  await fakeVnc(join(dir, "view.sock"), "view");
  await fakeVnc(join(dir, "control.sock"), "control", controlCloses);
  const display: BrowserDisplay = {
    env: {},
    size: { width: 1280, height: 800 },
    socket: (mode) => join(dir, `${mode}.sock`),
    alive: () => true,
    stop: async () => undefined,
  };
  let open: OpenHandover | undefined;
  const app: FastifyInstance = Fastify();
  await app.register(websocket);
  const gate = createBrowserHandoverGate({ onEvent: (event) => screen.onEvent(event) });
  const screen = registerBrowserScreenRoutes(app, {
    display: () => (options.screen === false ? undefined : display),
    unavailable: () => "服务器没有装 Xvfb 和 x11vnc",
    handover: { current: () => open ?? gate.current(), resolve: (id, decision) => gate.resolve(id, decision), onOwnerHold: (listener) => gate.onOwnerHold(listener) },
    requireOwner: () => {
      if (options.owner === false) throw Object.assign(new Error("请先登录"), { statusCode: 401 });
    },
    wsAllowed: () => options.owner !== false,
    log: { warn: () => undefined },
  });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => app.close());
  const connectScreen = (query = ""): Promise<{ socket: WebSocket; received: string[]; closed: Promise<number> }> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`${url.replace(/^http/, "ws")}${API_BASE}${BROWSER_SCREEN_VNC_PATH}${query}`);
      const received: string[] = [];
      const closed = new Promise<number>((done) => socket.once("close", (code) => done(code)));
      socket.on("message", (data: Buffer) => received.push(data.toString()));
      socket.once("open", () => resolve({ socket, received, closed }));
      socket.once("error", reject);
      socket.once("unexpected-response", (_request, response) => reject(new Error(`HTTP ${String(response.statusCode)}`)));
    });
  return {
    url,
    screen,
    gate,
    controlCloses,
    connectScreen,
    setOpen: (value: OpenHandover | undefined) => {
      open = value;
    },
  };
}

const waitFor = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

describe("browser screen routes", () => {
  it("gives owner holds control, keeps inline streams view-only, and returns 60 seconds after the last controller closes", async () => {
    const h = await harness();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.gate.take();
      const first = await h.connectScreen();
      const second = await h.connectScreen();
      const inline = await h.connectScreen("?view=1");
      // Let local socket I/O finish without advancing the idle timer.
      while (first.received.length === 0 || second.received.length === 0 || inline.received.length === 0) await new Promise<void>((done) => setImmediate(done));
      expect(first.received[0]).toBe("control:hello");
      expect(inline.received[0]).toBe("view:hello");
      first.socket.close();
      await first.closed;
      await h.controlCloses[0];
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.gate.current()).toBeDefined();
      second.socket.close();
      await second.closed;
      await h.controlCloses[1];
      await vi.advanceTimersByTimeAsync(59_999);
      expect(h.gate.current()).toBeDefined();
      const reconnected = await h.connectScreen();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.gate.current()).toBeDefined();
      reconnected.socket.close();
      await reconnected.closed;
      await h.controlCloses[2];
      await vi.advanceTimersByTimeAsync(59_999);
      expect(h.gate.current()).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.gate.current()).toBeUndefined();
      expect(inline.socket.readyState).toBe(WebSocket.OPEN);
      inline.socket.close();
      await inline.closed;
    } finally { vi.useRealTimers(); }
  });

  it("returns an owner hold after a minute even if no controller ever connects", async () => {
    const h = await harness();
    vi.useFakeTimers();
    try {
      h.gate.take();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(h.gate.current()).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.gate.current()).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it("says whether there is a screen and which hand-over is open", async () => {
    const off = await harness({ screen: false });
    expect(await (await fetch(`${off.url}${API_BASE}${BROWSER_SCREEN_PATH}`)).json()).toEqual({
      available: false,
      reason: "服务器没有装 Xvfb 和 x11vnc",
    });
    const on = await harness();
    on.setOpen({ handoverId: "h1", botId: "b", instruction: "登录 GitHub" });
    expect(await (await fetch(`${on.url}${API_BASE}${BROWSER_SCREEN_PATH}`)).json()).toEqual({
      available: true,
      handover: { handoverId: "h1", botId: "b", instruction: "登录 GitHub" },
    });
    const stranger = await harness({ owner: false });
    expect((await fetch(`${stranger.url}${API_BASE}${BROWSER_SCREEN_PATH}`)).status).toBe(401);
    await expect(stranger.connectScreen()).rejects.toThrow("HTTP 401");
  });

  it("bridges to the view-only server, and to the control one only while a hand-over is open", async () => {
    const h = await harness();
    const watcher = await h.connectScreen();
    await waitFor(() => watcher.received.length > 0);
    expect(watcher.received[0]).toBe("view:hello");
    watcher.socket.send(Buffer.from("key"));
    await waitFor(() => watcher.received.length > 1);
    expect(watcher.received[1]).toBe("view:key");

    h.setOpen({ handoverId: "h1", botId: "b", instruction: "登录" });
    const owner = await h.connectScreen();
    await waitFor(() => owner.received.length > 0);
    expect(owner.received[0]).toBe("control:hello");
    // The chat's inline screen asks to only watch: no input even while the hand-over is open.
    const inline = await h.connectScreen("?view=1");
    await waitFor(() => inline.received.length > 0);
    expect(inline.received[0]).toBe("view:hello");

    // Handing back ends the owner's input at once; the watcher keeps watching.
    h.setOpen(undefined);
    h.screen.onEvent({ type: "browser.handover.resolved", handoverId: "h1", decision: "returned" });
    expect(await owner.closed).toBe(SCREEN_CLOSED_HANDED_BACK);
    expect(watcher.socket.readyState).toBe(WebSocket.OPEN);
    expect(inline.socket.readyState).toBe(WebSocket.OPEN);
    watcher.socket.close();
    inline.socket.close();
  });

  it("hands a reloaded page the browser helper that is running, and nothing once it ends", async () => {
    const h = await harness();
    const read = async (): Promise<unknown> => (await fetch(`${h.url}${API_BASE}${BROWSER_SCREEN_PATH}`)).json();
    const at = 1;
    h.screen.onEvent({ type: "subagent.activity", id: "r1", botId: "b", role: "browser", state: "started", at });
    h.screen.onEvent({ type: "subagent.activity", id: "r1", botId: "b", role: "browser", state: "step", step: "打开 github.com", notice: "登录页", at });
    // Other roles are not the browser's: they never show up here.
    h.screen.onEvent({ type: "subagent.activity", id: "r2", botId: "b", role: "researcher", state: "step", step: "读 a.ts", at });
    expect(await read()).toEqual({
      available: true,
      activity: { id: "r1", botId: "b", role: "browser", state: "step", step: "打开 github.com", notice: "登录页", at },
    });
    h.screen.onEvent({ type: "subagent.activity", id: "r1", botId: "b", role: "browser", state: "finished", at });
    expect(await read()).toEqual({ available: true });
  });

  it("closes at once when there is no screen", async () => {
    const h = await harness({ screen: false });
    const { closed } = await h.connectScreen();
    expect(await closed).toBe(SCREEN_CLOSED_NO_SCREEN);
  });

  it("closes viewing and controlling bridges when their session is revoked", async () => {
    const options = { owner: true };
    const h = await harness(options);
    const watcher = await h.connectScreen();
    h.setOpen({ handoverId: "h1", botId: "b", instruction: "登录" });
    const controller = await h.connectScreen();
    try {
      await waitFor(() => watcher.received.length > 0 && controller.received.length > 0);
      options.owner = false;
      h.screen.closeUnauthorized();
      expect(await watcher.closed).toBe(4401);
      expect(await controller.closed).toBe(4401);
    } finally {
      watcher.socket.terminate();
      controller.socket.terminate();
    }
  });
});
