import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER } from "@pibot/protocol";
import { ApiClient, ApiRequestError } from "./client.js";

describe("ApiClient", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("does not restore a stale CSRF token after logout", async () => {
    const client = new ApiClient();
    client.setCsrfToken("old-token");
    let finishCheck!: (response: Response) => void;
    globalThis.fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>((resolve) => { finishCheck = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const checking = client.getAuthState();
    await client.logout();
    finishCheck(Response.json({ setupRequired: false, setupAllowedHere: true, signedIn: true, csrfToken: "old-token" }));
    await checking;
    expect(client.getCsrfToken()).toBeNull();
  });

  it("adds CSRF header to non-GET requests when csrfToken is set", async () => {
    const client = new ApiClient("/api/v1");
    client.setCsrfToken("test-csrf-123");

    let capturedHeaders: Headers | undefined;
    globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
      capturedHeaders = new Headers(init.headers);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    // GET should NOT include CSRF
    await client.request("/test", { method: "GET" });
    expect(capturedHeaders?.has(CSRF_HEADER)).toBe(false);

    // POST should include CSRF
    await client.request("/test", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(capturedHeaders?.get(CSRF_HEADER)).toBe("test-csrf-123");
  });

  it("does not declare a JSON body for body-less POSTs like logout", async () => {
    const client = new ApiClient("/api/v1");
    client.setCsrfToken("csrf");
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
      capturedHeaders = new Headers(init.headers);
      return new Response(null, { status: 204 });
    });
    await client.logout();
    expect(capturedHeaders?.has("Content-Type")).toBe(false);
    expect(capturedHeaders?.get(CSRF_HEADER)).toBe("csrf");

    await client.request("/x", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(capturedHeaders?.get("Content-Type")).toBe("application/json");
  });

  it("maps structured ApiError responses into ApiRequestError", async () => {
    const client = new ApiClient("/api/v1");

    globalThis.fetch = vi.fn().mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          code: "bad_password",
          message: "密码错误，请重新输入",
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }
      );
    });

    await expect(client.login({ password: "wrong" })).rejects.toMatchObject({
      name: "ApiRequestError",
      code: "bad_password",
      message: "密码错误，请重新输入",
      status: 401,
    });
  });

  it("provides fallback Chinese message when server error lacks message", async () => {
    const client = new ApiClient("/api/v1");

    globalThis.fetch = vi.fn().mockImplementation(async () => {
      return new Response("Internal Server Error", {
        status: 500,
        headers: { "Content-Type": "text/plain" },
      });
    });

    await expect(client.request("/some-endpoint")).rejects.toMatchObject({
      name: "ApiRequestError",
      message: "服务器内部错误，请稍后再试",
      status: 500,
    });
  });

  it("stores csrfToken from auth state response", async () => {
    const client = new ApiClient("/api/v1");

    globalThis.fetch = vi.fn().mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          setupRequired: false,
          setupAllowedHere: true,
          signedIn: true,
          csrfToken: "fresh-csrf-999",
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    });

    const state = await client.getAuthState();
    expect(state.csrfToken).toBe("fresh-csrf-999");
    expect(client.getCsrfToken()).toBe("fresh-csrf-999");
  });

  it("calls memories endpoints with correct paths and payload", async () => {
    const client = new ApiClient("/api/v1");
    client.setCsrfToken("csrf");
    let calledUrl = "";
    let calledMethod = "";

    globalThis.fetch = vi.fn().mockImplementation(async (url, init) => {
      calledUrl = String(url);
      calledMethod = init.method || "GET";
      return new Response(JSON.stringify({ memories: [], usage: { userChars: 0, userMax: 1500, botChars: {}, botMax: 2500 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await client.getMemories("bot-1");
    expect(calledUrl).toBe("/api/v1/memories?botId=bot-1");
    expect(calledMethod).toBe("GET");

    await client.saveMemoryNotes({ scope: "user", remove: [], add: ["[人物] 叫我老陈"] });
    expect(calledUrl).toBe("/api/v1/memories/batch");
    expect(calledMethod).toBe("POST");

    await client.getNoteBody("m1");
    expect(calledUrl).toBe("/api/v1/memories/m1/body");
    expect(calledMethod).toBe("GET");

    await client.saveNoteBody("m1", "正文");
    expect(calledUrl).toBe("/api/v1/memories/m1/body");
    expect(calledMethod).toBe("PUT");
  });

  it("calls wakeups endpoints with correct path", async () => {
    const client = new ApiClient("/api/v1");
    client.setCsrfToken("csrf");
    let calledUrl = "";

    globalThis.fetch = vi.fn().mockImplementation(async (url) => {
      calledUrl = String(url);
      return new Response(JSON.stringify({ wakeups: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await client.getWakeups("bot-guanjia");
    expect(calledUrl).toBe("/api/v1/bots/bot-guanjia/wakeups");
  });

  it("calls search endpoint with query params", async () => {
    const client = new ApiClient("/api/v1");
    let calledUrl = "";

    globalThis.fetch = vi.fn().mockImplementation(async (url) => {
      calledUrl = String(url);
      return new Response(JSON.stringify({ query: "部署", hits: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await client.search("部署", "bot:bot-1", 10);
    expect(calledUrl).toBe("/api/v1/search?q=%E9%83%A8%E7%BD%B2&limit=10&chat=bot%3Abot-1");

    await client.search("部署");
    expect(calledUrl).toBe("/api/v1/search?q=%E9%83%A8%E7%BD%B2&limit=20");
  });

  it("calls hosts and test endpoints with proper paths and payload", async () => {
    const client = new ApiClient("/api/v1");
    client.setCsrfToken("csrf");
    let calledUrl = "";
    let calledBody = "";

    globalThis.fetch = vi.fn().mockImplementation(async (url, init) => {
      calledUrl = String(url);
      calledBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          ok: true,
          message: "连接成功",
          host: { id: "aliyun", name: "阿里云", status: "ok" },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    });

    await client.testHost("aliyun", { resetHostKey: true });
    expect(calledUrl).toBe("/api/v1/hosts/aliyun/test");
    expect(calledBody).toBe(JSON.stringify({ resetHostKey: true }));
  });

  it("calls mcp presets endpoint", async () => {
    const client = new ApiClient("/api/v1");
    let calledUrl = "";

    globalThis.fetch = vi.fn().mockImplementation(async (url) => {
      calledUrl = String(url);
      return new Response(JSON.stringify({ presets: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const res = await client.getMcpPresets();
    expect(calledUrl).toBe("/api/v1/mcp/presets");
    expect(res.presets).toEqual([]);
  });
});
