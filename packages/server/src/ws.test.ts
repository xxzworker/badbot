import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebSocketTransport } from "./ws.js";

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  pings = 0;
  terminated = false;
  ping(): void {
    this.pings += 1;
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
    this.emit("close");
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
  send(): void {}
}

function transport() {
  return createWebSocketTransport({ onMessage: () => {}, onError: () => {}, onSlowConsumer: () => {}, heartbeatMs: 1000 });
}

describe("websocket heartbeat", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pings an idle client so a proxy does not close the quiet socket", () => {
    vi.useFakeTimers();
    const ws = transport();
    const socket = new FakeSocket();
    ws.accept(socket as unknown as WebSocket);
    for (let beat = 1; beat <= 3; beat += 1) {
      vi.advanceTimersByTime(1000);
      expect(socket.pings).toBe(beat);
      socket.emit("pong");
    }
    expect(socket.terminated).toBe(false);
    expect(ws.clientCount()).toBe(1);
    ws.close();
  });

  it("drops a client that stopped answering", () => {
    vi.useFakeTimers();
    const ws = transport();
    const socket = new FakeSocket();
    ws.accept(socket as unknown as WebSocket);
    vi.advanceTimersByTime(1000);
    expect(socket.pings).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(socket.terminated).toBe(true);
    expect(ws.clientCount()).toBe(0);
    ws.close();
  });
});
