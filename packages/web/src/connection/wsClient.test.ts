import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "@pibot/protocol";
import { RequestError, WS_CONNECT_TIMEOUT_MS, WsClient } from "./wsClient.js";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  sentData: string[] = [];

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }, 10);
  }

  send(data: string) {
    this.sentData.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  emitMessage(data: ServerFrame) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

describe("WsClient", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllTimers();
  });

  it("connects and emits connected status", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws" });
    const statuses: string[] = [];
    client.onStatusChange((s) => statuses.push(s));

    client.connect();
    expect(statuses).toContain("connecting");

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(statuses).toContain("connected");
    expect(client.getStatus()).toBe("connected");

    client.disconnect();
    expect(client.getStatus()).toBe("disconnected");
  });

  it("sends request frame and resolves when matching response frame arrives", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws" });
    client.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const ws = MockWebSocket.instances[0]!;
    const reqPromise = client.request({ type: "bots.list" });

    expect(ws.sentData).toHaveLength(1);
    const sentFrame = JSON.parse(ws.sentData[0]!) as { id: string; req: { type: string } };
    expect(sentFrame.req.type).toBe("bots.list");

    // Server responds
    ws.emitMessage({
      kind: "res",
      id: sentFrame.id,
      ok: true,
      result: {
        type: "bots.list",
        bots: [{ id: "b-1", name: "Bot 1", state: "idle", activeJobs: 0 }],
      },
    });

    const result = await reqPromise;
    expect(result.type).toBe("bots.list");
    if (result.type === "bots.list") {
      expect(result.bots).toHaveLength(1);
    }
    client.disconnect();
  });

  it("allows a slow send acknowledgement to use an operation-specific timeout", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws", requestTimeoutMs: 20 });
    client.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const ws = MockWebSocket.instances[0]!;
    const reqPromise = client.request({ type: "chat.send", botId: "b-1", text: "hello" }, 100);
    const sentFrame = JSON.parse(ws.sentData[0]!) as { id: string };
    await new Promise((resolve) => setTimeout(resolve, 30));
    ws.emitMessage({ kind: "res", id: sentFrame.id, ok: true, result: { type: "ack" } });

    await expect(reqPromise).resolves.toEqual({ type: "ack" });
    client.disconnect();
  });

  it("queues a request until the socket opens", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws" });
    client.connect();
    const reqPromise = client.request({ type: "bots.list" });
    expect(MockWebSocket.instances[0]!.sentData).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 25));
    const ws = MockWebSocket.instances[0]!;
    expect(ws.sentData).toHaveLength(1);
    const sentFrame = JSON.parse(ws.sentData[0]!) as { id: string };
    ws.emitMessage({
      kind: "res",
      id: sentFrame.id,
      ok: true,
      result: { type: "ack" },
    });
    await expect(reqPromise).resolves.toEqual({ type: "ack" });
    client.disconnect();
  });

  it("sends a request issued while reconnecting once the socket opens", async () => {
    const client = new WsClient({
      url: "ws://localhost:8788/ws",
      reconnectInitialDelayMs: 20,
      requestTimeoutMs: 500,
    });
    client.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));
    MockWebSocket.instances[0]!.close();

    const reqPromise = client.request({ type: "bots.list" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const ws = MockWebSocket.instances[1]!;
    expect(ws.sentData).toHaveLength(1);
    const sentFrame = JSON.parse(ws.sentData[0]!) as { id: string };
    ws.emitMessage({
      kind: "res",
      id: sentFrame.id,
      ok: true,
      result: { type: "ack" },
    });
    await expect(reqPromise).resolves.toEqual({ type: "ack" });
    client.disconnect();
  });

  it("rejects waiting requests when disconnect is explicit", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws", requestTimeoutMs: 1000 });
    const reqPromise = client.request({ type: "bots.list" });
    client.disconnect();
    await expect(reqPromise).rejects.toThrow("WebSocket disconnected");
  });

  it("rejects request if server returns error frame", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws" });
    client.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const ws = MockWebSocket.instances[0]!;
    const reqPromise = client.request({ type: "chat.abort", botId: "b-1" });

    const sentFrame = JSON.parse(ws.sentData[0]!) as { id: string };
    ws.emitMessage({
      kind: "res",
      id: sentFrame.id,
      ok: false,
      error: { code: "NOT_RUNNING", message: "Bot is not running" },
    });

    await expect(reqPromise).rejects.toThrow("Bot is not running");
    // A refusal keeps its code, so the chat can show the reason instead of only a red mark.
    await expect(reqPromise).rejects.toBeInstanceOf(RequestError);
    await expect(reqPromise).rejects.toMatchObject({ code: "NOT_RUNNING" });
    client.disconnect();
  });

  it("dispatches server events to registered listeners", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws" });
    client.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const events: unknown[] = [];
    client.onEvent((ev) => events.push(ev));

    const ws = MockWebSocket.instances[0]!;
    ws.emitMessage({
      kind: "ev",
      event: { type: "turn.state", botId: "b-1", state: "running" },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: "turn.state", botId: "b-1", state: "running" });
    client.disconnect();
  });

  it("holds events that arrive before anyone listens for the first listener", async () => {
    const client = new WsClient({ url: "ws://localhost:8788/ws" });
    client.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));

    MockWebSocket.instances[0]!.emitMessage({
      kind: "ev",
      event: { type: "turn.state", botId: "b-1", state: "running" },
    });

    const first: unknown[] = [];
    const second: unknown[] = [];
    client.onEvent((ev) => first.push(ev));
    client.onEvent((ev) => second.push(ev));
    expect(first).toEqual([{ type: "turn.state", botId: "b-1", state: "running" }]);
    expect(second).toEqual([]);
    client.disconnect();
  });

  describe("reconnection with fake timers", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("detaches a closing socket before reconnecting after resume", async () => {
      const client = new WsClient({ url: "ws://localhost:8788/ws" });
      client.connect();
      vi.advanceTimersByTime(10);
      const previous = MockWebSocket.instances[0]!;
      const pending = client.request({ type: "bots.list" });
      const rejected = expect(pending).rejects.toThrow("Connection lost");
      previous.readyState = MockWebSocket.CLOSING;
      client.verifyConnection();
      vi.advanceTimersByTime(10);
      previous.close();
      expect(client.getStatus()).toBe("connected");
      const socket = MockWebSocket.instances[1]!;
      const request = client.request({ type: "bots.list" });
      const frame = JSON.parse(socket.sentData.at(-1)!) as { id: string };
      socket.emitMessage({ kind: "res", id: frame.id, ok: true, result: { type: "bots.list", bots: [] } });
      await expect(request).resolves.toMatchObject({ type: "bots.list" });
      await rejected;
      client.disconnect();
    });

    it("applies ±20% jitter to reconnect backoff", () => {
      const client = new WsClient({
        url: "ws://localhost:8788/ws",
        reconnectInitialDelayMs: 1000,
      });

      client.connect();
      // Socket instance 0 created
      const ws0 = MockWebSocket.instances[0]!;
      // Trigger unexpected close
      ws0.close();

      expect(client.getStatus()).toBe("reconnecting");
      expect(MockWebSocket.instances).toHaveLength(1);

      // Even with maximum negative jitter (-20%), delay is at least 800ms
      vi.advanceTimersByTime(790);
      expect(MockWebSocket.instances).toHaveLength(1);

      // With maximum positive jitter (+20%), delay is at most 1200ms
      vi.advanceTimersByTime(420);
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2);

      client.disconnect();
    });

    it("reconnects immediately when online event fires", () => {
      const windowListeners: Record<string, () => void> = {};
      const mockWindow = {
        addEventListener: vi.fn((event: string, cb: () => void) => {
          windowListeners[event] = cb;
        }),
        removeEventListener: vi.fn((event: string) => {
          delete windowListeners[event];
        }),
        location: { protocol: "http:", host: "localhost:5173" },
      };
      vi.stubGlobal("window", mockWindow);

      const client = new WsClient({
        url: "ws://localhost:8788/ws",
        reconnectInitialDelayMs: 10000,
      });

      client.connect();
      const ws0 = MockWebSocket.instances[0]!;
      ws0.close();

      expect(client.getStatus()).toBe("reconnecting");
      expect(MockWebSocket.instances).toHaveLength(1);

      // Fire window online event before timer expires
      windowListeners["online"]?.();

      // Immediate reconnect attempted
      expect(MockWebSocket.instances).toHaveLength(2);

      // Focusing the window (a laptop waking up) checks the socket too.
      MockWebSocket.instances[1]!.close();
      windowListeners["focus"]?.();
      expect(MockWebSocket.instances).toHaveLength(3);

      client.disconnect();
    });

    it("replaces an open socket that no longer answers, and keeps one that does", async () => {
      const client = new WsClient({ url: "ws://localhost:8788/ws", reconnectInitialDelayMs: 10000 });
      client.connect();
      vi.advanceTimersByTime(10);
      const ws0 = MockWebSocket.instances[0]!;
      expect(client.getStatus()).toBe("connected");

      client.verifyConnection(4000);
      const probe = JSON.parse(ws0.sentData.at(-1)!) as { id: string; req: { type: string } };
      expect(probe.req.type).toBe("bots.list");
      ws0.emitMessage({ kind: "res", id: probe.id, ok: true, result: { type: "bots.list", bots: [] } });
      await vi.advanceTimersByTimeAsync(5000);
      expect(MockWebSocket.instances).toHaveLength(1);

      // Asleep and woken: the socket still reads open, but nothing comes back.
      client.verifyConnection(4000);
      await vi.advanceTimersByTimeAsync(4001);
      expect(MockWebSocket.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10);
      expect(client.getStatus()).toBe("connected");

      client.disconnect();
    });

    it("probes even with a request in flight, and keeps a socket whose slow answer still arrives", async () => {
      const client = new WsClient({ url: "ws://localhost:8788/ws", reconnectInitialDelayMs: 10000 });
      client.connect();
      vi.advanceTimersByTime(10);
      const ws0 = MockWebSocket.instances[0]!;
      expect(client.getStatus()).toBe("connected");

      const pending = client.request({ type: "bots.list" });
      client.verifyConnection(4000);
      // A second resume event in the same moment (focus after visibilitychange) sends no second probe.
      client.verifyConnection(4000);
      expect(ws0.sentData).toHaveLength(2);
      // A slow cellular answer to the earlier request arrives before the probe gives up.
      await vi.advanceTimersByTimeAsync(3000);
      const sent = JSON.parse(ws0.sentData[0]!) as { id: string };
      ws0.emitMessage({ kind: "res", id: sent.id, ok: true, result: { type: "bots.list", bots: [] } });
      await expect(pending).resolves.toMatchObject({ type: "bots.list" });
      await vi.advanceTimersByTimeAsync(1001);
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(client.getStatus()).toBe("connected");
      client.disconnect();
    });

    it("replaces a silent socket once an in-flight request times out", async () => {
      const client = new WsClient({ url: "ws://localhost:8788/ws", reconnectInitialDelayMs: 10000 });
      client.connect();
      vi.advanceTimersByTime(10);
      // Sent just before the tab was hidden; the server dropped the socket without a close event.
      const pending = client.request({ type: "chat.previews" });
      const rejected = expect(pending).rejects.toThrow("Connection lost");
      // The tab comes back: the probe goes out although a request is in flight, and nothing answers.
      client.verifyConnection(4000);
      await vi.advanceTimersByTimeAsync(3999);
      expect(MockWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(MockWebSocket.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10);
      expect(client.getStatus()).toBe("connected");
      client.disconnect();
    });

    it("keeps a socket that still delivers frames when a slow request times out", async () => {
      const client = new WsClient({ url: "ws://localhost:8788/ws", reconnectInitialDelayMs: 10000 });
      client.connect();
      vi.advanceTimersByTime(10);
      const ws0 = MockWebSocket.instances[0]!;
      const pending = client.request({ type: "chat.previews" });
      const rejected = expect(pending).rejects.toThrow("Request timeout (chat.previews)");
      vi.advanceTimersByTime(1000);
      ws0.emitMessage({ kind: "ev", event: { type: "turn.state", botId: "b", state: "idle" } } as ServerFrame);
      await vi.advanceTimersByTimeAsync(15000);
      await rejected;
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(client.getStatus()).toBe("connected");
      client.disconnect();
    });

    it("replaces a handshake that never opens", () => {
      class StuckWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = StuckWebSocket.CONNECTING;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: ((err: unknown) => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(public url: string) {
          MockWebSocket.instances.push(this as unknown as MockWebSocket);
        }
        send(): void {}
        close(): void {
          this.readyState = StuckWebSocket.CLOSED;
        }
      }
      vi.stubGlobal("WebSocket", StuckWebSocket);

      const client = new WsClient({
        url: "ws://localhost:8788/ws",
        reconnectInitialDelayMs: 20,
      });
      client.connect();
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(client.getStatus()).toBe("connecting");

      vi.advanceTimersByTime(WS_CONNECT_TIMEOUT_MS);
      expect(client.getStatus()).toBe("reconnecting");
      vi.advanceTimersByTime(30);
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2);

      client.disconnect();
    });

    it("replaces a CONNECTING socket after the tab comes back", () => {
      class StuckWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = StuckWebSocket.CONNECTING;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: ((err: unknown) => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(public url: string) {
          MockWebSocket.instances.push(this as unknown as MockWebSocket);
        }
        send(): void {}
        close(): void {
          this.readyState = StuckWebSocket.CLOSED;
        }
      }
      vi.stubGlobal("WebSocket", StuckWebSocket);

      const client = new WsClient({
        url: "ws://localhost:8788/ws",
        reconnectInitialDelayMs: 10000,
      });
      client.connect();
      expect(MockWebSocket.instances).toHaveLength(1);

      vi.advanceTimersByTime(1999);
      client.reconnectImmediately();
      expect(MockWebSocket.instances).toHaveLength(1);

      vi.advanceTimersByTime(1);
      client.reconnectImmediately();
      expect(MockWebSocket.instances).toHaveLength(2);

      client.disconnect();
    });

    it("replaces a handshake that hangs after the tab comes back before the banner would show", () => {
      class HangingWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = HangingWebSocket.CONNECTING;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: ((err: unknown) => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(public url: string) {
          MockWebSocket.instances.push(this as unknown as MockWebSocket);
          // Only the first handshake hangs (iOS Safari right after a resume); later ones open.
          if (MockWebSocket.instances.length === 1) return;
          setTimeout(() => {
            this.readyState = HangingWebSocket.OPEN;
            this.onopen?.();
          }, 10);
        }
        send(): void {}
        close(): void {
          this.readyState = HangingWebSocket.CLOSED;
        }
      }
      vi.stubGlobal("WebSocket", HangingWebSocket);

      const client = new WsClient({ url: "ws://localhost:8788/ws" });
      client.reconnectImmediately();
      client.reconnectImmediately();
      expect(MockWebSocket.instances).toHaveLength(1);
      vi.advanceTimersByTime(3499);
      expect(MockWebSocket.instances).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(MockWebSocket.instances).toHaveLength(2);
      vi.advanceTimersByTime(10);
      expect(client.getStatus()).toBe("connected");
      client.disconnect();
    });

    it("starts the backoff over when the tab comes back", () => {
      class RefusedWebSocket {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = RefusedWebSocket.CONNECTING;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onerror: ((err: unknown) => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(public url: string) {
          MockWebSocket.instances.push(this as unknown as MockWebSocket);
          setTimeout(() => {
            this.readyState = RefusedWebSocket.CLOSED;
            this.onclose?.();
          }, 5);
        }
        send(): void {}
        close(): void {
          this.readyState = RefusedWebSocket.CLOSED;
        }
      }
      vi.stubGlobal("WebSocket", RefusedWebSocket);

      const client = new WsClient({ url: "ws://localhost:8788/ws", reconnectInitialDelayMs: 1000, reconnectMaxDelayMs: 10000 });
      client.connect();
      // Away long enough for the backoff to reach its ceiling.
      vi.advanceTimersByTime(120_000);
      const before = MockWebSocket.instances.length;

      client.reconnectImmediately();
      expect(MockWebSocket.instances).toHaveLength(before + 1);
      // That attempt fails too: while the phone's network wakes, retries follow every half second
      // or so and do not grow.
      vi.advanceTimersByTime(5 + 600);
      expect(MockWebSocket.instances).toHaveLength(before + 2);
      vi.advanceTimersByTime(5 + 600);
      expect(MockWebSocket.instances).toHaveLength(before + 3);

      client.disconnect();
    });

    it("reconnects immediately when visibilitychange fires with visible state", () => {
      const docListeners: Record<string, () => void> = {};
      const mockDocument = {
        visibilityState: "visible",
        addEventListener: vi.fn((event: string, cb: () => void) => {
          docListeners[event] = cb;
        }),
        removeEventListener: vi.fn((event: string) => {
          delete docListeners[event];
        }),
      };
      const mockWindow = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        location: { protocol: "http:", host: "localhost:5173" },
      };
      vi.stubGlobal("window", mockWindow);
      vi.stubGlobal("document", mockDocument);

      const client = new WsClient({
        url: "ws://localhost:8788/ws",
        reconnectInitialDelayMs: 10000,
      });

      client.connect();
      const ws0 = MockWebSocket.instances[0]!;
      ws0.close();

      expect(client.getStatus()).toBe("reconnecting");
      expect(MockWebSocket.instances).toHaveLength(1);

      // Fire visibilitychange with document visible
      docListeners["visibilitychange"]?.();

      // Immediate reconnect attempted
      expect(MockWebSocket.instances).toHaveLength(2);

      client.disconnect();
    });
  });
});
