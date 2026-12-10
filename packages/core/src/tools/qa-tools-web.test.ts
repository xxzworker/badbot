/**
 * qa-tools-edge: web_fetch against a local fake server (no network).
 * Oversized pages, redirect loops, non-UTF-8 bodies, and the private-address policy.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { stripUntrustedFence } from "../untrusted.js";
import { createWebTools, isBlockedFetchUrl, WEB_FETCH_MAX_BYTES } from "./web.js";

interface FakeServer {
  origin: string;
  requests: string[];
  close: () => Promise<void>;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function startServer(handler: Handler): Promise<FakeServer> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind a port");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

const publicDns = async (): Promise<string[]> => ["93.184.216.34"];

function webFetch(deps: Parameters<typeof createWebTools>[0]) {
  const tool = createWebTools(deps).find((entry: ToolDefinition) => entry.name === "web_fetch");
  if (tool === undefined) throw new Error("web_fetch missing");
  return tool;
}

async function fetchText(
  tool: ReturnType<typeof webFetch>,
  params: { url: string; maxChars?: number },
): Promise<string> {
  const result = await tool.execute("qa", params, undefined, undefined, {} as never);
  return stripUntrustedFence(
    result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
  );
}

const GBK_BYTES = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
const GBK_TEXT = "中文测试";

const servers: FakeServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe("qa: web_fetch against a local server", () => {
  it("refuses a page whose Content-Length is over the 2 MB cap", async () => {
    const server = await startServer((_request, response) => {
      const body = Buffer.alloc(3 * 1024 * 1024, 0x61);
      response.writeHead(200, { "content-type": "text/plain", "content-length": String(body.byteLength) });
      response.end(body);
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    await expect(fetchText(tool, { url: `${server.origin}/huge` })).rejects.toThrow(/2 MB/);
  }, 20_000);

  it("refuses a chunked page over the 2 MB cap (no Content-Length to check first)", async () => {
    const chunk = Buffer.alloc(256 * 1024, 0x62);
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      for (let index = 0; index < 12; index += 1) response.write(chunk);
      response.end();
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    await expect(fetchText(tool, { url: `${server.origin}/chunked` })).rejects.toThrow(/2 MB/);
  }, 20_000);

  it("stops a redirect loop after MAX_REDIRECTS hops", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(302, { location: "/loop" });
      response.end();
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    await expect(fetchText(tool, { url: `${server.origin}/loop` })).rejects.toThrow(/重定向次数过多/);
    // Initial request + 5 followed hops, then the loop stops.
    expect(server.requests).toHaveLength(6);
  });

  it("decodes a GBK page declared in the Content-Type header", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=gbk" });
      response.end(Buffer.concat([Buffer.from("<html><body><p>"), GBK_BYTES, Buffer.from("</p></body></html>")]));
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    const text = await fetchText(tool, { url: `${server.origin}/gbk` });
    expect(text).toContain(GBK_TEXT);
    expect(text).not.toContain("\uFFFD");
  });

  it("decodes a GBK page that only declares the charset in <meta>", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        Buffer.concat([
          Buffer.from('<html><head><meta charset="gbk"></head><body><p>'),
          GBK_BYTES,
          Buffer.from("</p></body></html>"),
        ]),
      );
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    const text = await fetchText(tool, { url: `${server.origin}/gbk-meta` });
    expect(text).toContain(GBK_TEXT);
    expect(text).not.toContain("\uFFFD");
  });

  it("falls back to UTF-8 when the declared charset is not one Node knows", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain; charset=bogus-charset" });
      response.end("plain ascii");
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    const text = await fetchText(tool, { url: `${server.origin}/bogus` });
    expect(text).toContain("plain ascii");
  });

  it("sends a plain HTTP request to localhost only when private addresses are allowed", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("local ok");
    });
    servers.push(server);
    const blocked = webFetch({ fetch, getSearchConfig: () => ({}), resolve: publicDns });
    await expect(fetchText(blocked, { url: `${server.origin}/` })).rejects.toThrow(/拒绝访问/);
    expect(server.requests).toHaveLength(0);
    const allowed = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    expect(await fetchText(allowed, { url: `${server.origin}/` })).toContain("local ok");
  });

  it("refuses a public redirect that points at the local server", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("should not be reached");
    });
    servers.push(server);
    const tool = webFetch({
      fetch: async (input) => {
        if (String(input) === "https://example.com/start") {
          return new Response(null, { status: 302, headers: { location: `${server.origin}/private` } });
        }
        return new Response("unexpected", { status: 200 });
      },
      getSearchConfig: () => ({}),
      resolve: publicDns,
    });
    await expect(fetchText(tool, { url: "https://example.com/start" })).rejects.toThrow(/拒绝访问重定向目标/);
    expect(server.requests).toHaveLength(0);
  });

  it("times a hanging server out after the hard-coded 15 s and says so", async () => {
    // A server that accepts the request and never answers. WEB_FETCH_TIMEOUT_MS is not injectable,
    // so this is the one slow test in the file.
    const server = await startServer(() => {
      // intentionally no response
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    const started = Date.now();
    await expect(fetchText(tool, { url: `${server.origin}/hang` })).rejects.toThrow(/请求超时/);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(14_000);
    expect(elapsed).toBeLessThan(25_000);
  }, 30_000);

  it("truncates a 200 KB page to the default character budget with a marker", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("z".repeat(200 * 1024));
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    const text = await fetchText(tool, { url: `${server.origin}/long` });
    expect(text.length).toBeLessThanOrEqual(6_010);
    expect(text).toContain("[已截断]");
  });

  it("accepts a 2 MB page but still truncates what the model sees", async () => {
    const body = Buffer.alloc(WEB_FETCH_MAX_BYTES, 0x7a);
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain", "content-length": String(body.byteLength) });
      response.end(body);
    });
    servers.push(server);
    const tool = webFetch({ fetch, getSearchConfig: () => ({}), allowPrivate: true, resolve: publicDns });
    const text = await fetchText(tool, { url: `${server.origin}/at-cap`, maxChars: 400 });
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text).toContain("[已截断]");
  }, 20_000);
});

describe("qa: web_search keeps its answer small", () => {
  it("clips a hostile result title and URL instead of pasting them into the context", async () => {
    const hugeTitle = "T".repeat(100_000);
    const hugeUrl = `https://example.com/${"u".repeat(100_000)}`;
    const html = `<html><body><a class="result__a" href="${hugeUrl}">${hugeTitle}</a>`
      + `<a class="result__snippet">snippet</a></body></html>`;
    const search = createWebTools({
      fetch: async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
      getSearchConfig: () => ({}),
    })[0];
    if (search === undefined) throw new Error("web_search missing");
    const result = await search.execute("big", { query: "x", engine: "duckduckgo" }, undefined, undefined, {} as never);
    const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    expect(text.length).toBeLessThan(10_000);
    expect(text).toContain("T".repeat(300));
    expect(text).toContain("https://example.com/");
  });
});

describe("qa: private-address policy", () => {
  it("blocks loopback, link-local, CGNAT and IPv4-mapped literals", () => {
    for (const url of [
      "http://0.0.0.0/",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://172.20.0.1/",
      "http://192.168.0.1/",
      "http://[::1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
    ]) {
      expect(isBlockedFetchUrl(url), url).toBe(true);
    }
    expect(isBlockedFetchUrl("http://example.com/")).toBe(false);
  });

  it("allows the deliberately permitted ranges", () => {
    // Clash/Surge fake-IP answers from 198.18/15 and public documentation ranges stay open.
    expect(isBlockedFetchUrl("http://198.18.0.1/")).toBe(false);
    expect(isBlockedFetchUrl("http://93.184.216.34/")).toBe(false);
  });

  it("blocks every IPv4-embedded private IPv6 spelling", () => {
    for (const url of [
      "http://[::ffff:0:127.0.0.1]/",
      "http://[64:ff9b::7f00:1]/",
      "http://[::127.0.0.1]/",
    ]) {
      expect(isBlockedFetchUrl(url), url).toBe(true);
    }
  });

  it("blocks a public-looking name whose resolver answers with a private address", async () => {
    const tool = webFetch({
      fetch: async () => {
        throw new Error("should not fetch");
      },
      getSearchConfig: () => ({}),
      resolve: async (host) =>
        host === "internal.example" || host.endsWith("nip.io") ? ["10.1.2.3"] : ["93.184.216.34"],
    });
    await expect(fetchText(tool, { url: "http://internal.example/" })).rejects.toThrow(/内网/);
    await expect(fetchText(tool, { url: "http://127.0.0.1.nip.io/" })).rejects.toThrow(/内网/);
  });

  it("blocks short and decimal IPv4 forms before any DNS lookup", async () => {
    const tool = webFetch({
      fetch: async () => {
        throw new Error("should not fetch");
      },
      getSearchConfig: () => ({}),
      resolve: async () => ["93.184.216.34"],
    });
    // The URL parser turns 127.1 and 2130706433 into 127.0.0.1, so the literal check stops both.
    await expect(fetchText(tool, { url: "http://127.1/" })).rejects.toThrow(/拒绝访问/);
    await expect(fetchText(tool, { url: "http://2130706433/" })).rejects.toThrow(/拒绝访问/);
  });
});
