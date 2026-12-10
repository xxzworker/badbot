import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.closed = true;
  }
}

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  };
}

describe("early socket", () => {
  beforeEach(() => {
    vi.resetModules();
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("window", { location: { protocol: "http:", host: "pibot.test" }, addEventListener: () => {}, removeEventListener: () => {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("waits for the auth check when this browser was not signed in", async () => {
    const early = await import("./earlyClient.js");
    early.openEarlyClient();
    expect(MockWebSocket.instances).toHaveLength(0);

    early.settleEarlyClient(true);
    expect(localStorage.getItem("pibot.signedIn")).toBe("1");
  });

  it("hands the socket opened at startup to the app", async () => {
    localStorage.setItem("pibot.signedIn", "1");
    const early = await import("./earlyClient.js");
    early.openEarlyClient();
    expect(MockWebSocket.instances).toHaveLength(1);

    early.settleEarlyClient(true);
    const client = early.takeWsClient();
    expect(client.getStatus()).toBe("connecting");
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(early.takeWsClient()).not.toBe(client);
  });

  it("closes the early socket and forgets the sign-in when signed out", async () => {
    localStorage.setItem("pibot.signedIn", "1");
    const early = await import("./earlyClient.js");
    early.openEarlyClient();
    early.settleEarlyClient(false);
    expect(MockWebSocket.instances[0]!.closed).toBe(true);
    expect(localStorage.getItem("pibot.signedIn")).toBeNull();
  });
});
