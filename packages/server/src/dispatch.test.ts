import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ServerFrame } from "@pibot/protocol";
import { createFrameDispatcher } from "./dispatch.js";
import { createBrowserHandoverGate } from "@pibot/core";

describe("WebSocket dispatcher errors", () => {
  it.each([true, false])("browser.take acknowledges only with a screen (%s)", async (available) => {
    const gate = createBrowserHandoverGate();
    const unused = (): never => { throw new Error("unused"); };
    const dispatcher = createFrameDispatcher({ log: { error: vi.fn() }, wsTransport: unused, chatHandlers: unused, reactionHandlers: unused, roomHandlers: unused, botViews: () => [], handoverGate: gate, browserScreenReady: () => available });
    expect(await dispatcher.dispatch({ type: "browser.take" })).toEqual(available ? { ok: true, result: { type: "ack" } } : { ok: false, code: "not_found", message: "现在没有浏览器画面" });
    expect(gate.current() !== undefined).toBe(available);
    if (available) gate.resolve(gate.current()!.handoverId, "returned");
  });

  it.each(["chat.history", "chat.send"])("logs %s failures without exposing details", async (type) => {
    const detail = "provider credential detail at /srv/private/history.jsonl";
    const fail = (): never => { throw new Error(detail); };
    const frames: ServerFrame[] = [];
    const log = { error: vi.fn() };
    const dispatcher = createFrameDispatcher({
      log,
      wsTransport: () => ({
        accept: () => {},
        send: (_socket, frame) => { frames.push(frame); },
        broadcast: () => {},
        closeUnauthorized: () => {},
        clientCount: () => 0,
        slowConsumerDrops: () => 0,
        close: () => {},
      }),
      chatHandlers: fail,
      reactionHandlers: fail,
      roomHandlers: fail,
      botViews: () => [],
    });
    // The transport stand-in only records frames; no real socket is opened.
    const socket = {} as WebSocket;
    await dispatcher.handleFrame(socket, JSON.stringify({ id: "request-1", req: { type, botId: "main" } }));
    expect(frames).toEqual([{
      kind: "res", id: "request-1", ok: false,
      error: { code: "internal", message: "服务器内部错误，请稍后重试" },
    }]);
    expect(log.error).toHaveBeenCalledWith({ err: detail }, expect.any(String));
  });
});
