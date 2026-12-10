import { describe, expect, it } from "vitest";
import { stripUntrustedFence } from "../untrusted.js";
import {
  createWebTools,
  extractReadableText,
  isBlockedFetchUrl,
  parseBaiduHtml,
  parseBraveHtml,
  parseDuckDuckGoHtml,
  parseYahooHtml,
  WEB_SNIPPET_CHARS,
  WEB_FETCH_MAX_BYTES,
} from "./web.js";

const DDG_HTML = `
<html><body>
  <a class="result__a" href="https://example.com/alpha">Alpha Title</a>
  <a class="result__snippet">Alpha snippet about cats.</a>
  <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fbeta">Beta Title</a>
  <a class="result__snippet">Beta snippet about dogs.</a>
</body></html>
`;

// Trimmed from live result pages (2026-11).
const BRAVE_HTML = `
<div class="snippet svelte-x" data-pos="1" data-type="web"><a href="https://nodejs.org/en" class="l1"><div class="site-name">Node.js</div>
<div class="title search-snippet-title line-clamp-1" title="Node.js">Node.js</div></a>
<div class="generic-snippet"><div class="content desktop-default-regular"><!---->Node.js® is <strong>a free</strong> runtime.<!----></div></div>
<div class="result-cluster"><div class="snippet"><a href="https://nodejs.org/en/blog" class="title">Blog</a></div></div></div>
<div class="snippet svelte-x" data-pos="2" data-type="web"><a href="https://en.wikipedia.org/wiki/Node.js" class="l1">
<div class="title search-snippet-title" title="Node.js - Wikipedia">Node.js - Wikipedia</div></a>
<div class="content t-primary">Cross-platform JavaScript runtime.</div></div>
`;

const YAHOO_HTML = `
<li><div class="dd algo algo-sr Sr"><div class="compTitle"><a class="d-ib" href="https://r.search.yahoo.com/_ylt=A2;_ylu=Y2/RV=2/RE=1/RO=10/RU=https%3a%2f%2fen.wikipedia.org%2fwiki%2fNodejs/RK=2/RS=jM-">
<span>Wikipedia</span><h3 class="title"><span>Node.js - Wikipedia</span></h3></a></div>
<div class="compText aAbs"><p> <b>Node</b>.<b>js</b> is a runtime&reg;. </p></div></div></li>
`;

const BAIDU_HTML = `
<div class="result c-container xpath-log new-pmd" srcid="1599" id="1" tpl="www_index" mu="https://nodejs.org/en">
<h3 class="cosc-title"><a href="http://www.baidu.com/link?url=abc"><span><!--s-text--><em>Node.js</em> — Run JavaScript Everywhere<!--/s-text--></span></a></h3>
<span class="summary-text_15QGa"><!--s-text-->Node.js® is a free runtime.<!--/s-text--></span><div class="cos-image-background" style="x
</div>
<div class="result-op c-container" mu="http://28608.recommend_list.baidu.com"><h3>大家还在搜</h3></div>
`;

const PAGE_HTML = `
<html>
  <head><style>body{color:red}</style><script>alert(1)</script></head>
  <body>
    <nav>ignore me</nav>
    <h1>Hello</h1>
    <p>World of <a href="https://ex.com/x">links</a>.</p>
  </body>
</html>
`;

/** Offline stand-in for DNS: every name is public unless the test says otherwise. */
const publicDns = async (): Promise<string[]> => ["93.184.216.34"];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("isBlockedFetchUrl", () => {
  it("allows public http(s) and blocks file/private/localhost", () => {
    expect(isBlockedFetchUrl("https://example.com/a")).toBe(false);
    expect(isBlockedFetchUrl("http://example.com")).toBe(false);
    expect(isBlockedFetchUrl("file:///etc/passwd")).toBe(true);
    expect(isBlockedFetchUrl("https://localhost/x")).toBe(true);
    expect(isBlockedFetchUrl("http://127.0.0.1/")).toBe(true);
    expect(isBlockedFetchUrl("http://10.0.0.8/a")).toBe(true);
    expect(isBlockedFetchUrl("http://172.16.4.1/a")).toBe(true);
    expect(isBlockedFetchUrl("http://192.168.1.1/a")).toBe(true);
    expect(isBlockedFetchUrl("http://[::1]/")).toBe(true);
    expect(isBlockedFetchUrl("not a url")).toBe(true);
    expect(isBlockedFetchUrl("http://[::ffff:127.0.0.1]/")).toBe(true);
    expect(isBlockedFetchUrl("http://[::ffff:a9fe:a9fe]/latest/meta-data")).toBe(true);
    expect(isBlockedFetchUrl("http://2852039166/")).toBe(true);
    expect(isBlockedFetchUrl("http://100.101.102.103/")).toBe(true);
  });

  it("allows private URLs when opted in", () => {
    expect(isBlockedFetchUrl("http://127.0.0.1/", true)).toBe(false);
    expect(isBlockedFetchUrl("file:///etc/passwd", true)).toBe(true);
  });
});

describe("extractReadableText", () => {
  it("replaces invalid numeric entities instead of failing the whole page", () => {
    expect(extractReadableText("<p>before &#1114112; &#x110000; &#55296; &#0; after &#x1f431;</p>"))
      .toBe("before � � � � after 🐱");
  });

  it("strips script/style/nav and keeps headings and links", () => {
    const text = extractReadableText(PAGE_HTML);
    expect(text).toContain("# Hello");
    expect(text).toContain("[links](https://ex.com/x)");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("ignore me");
    expect(text).not.toContain("color:red");
  });
});

describe("parseDuckDuckGoHtml", () => {
  it("reads result__a blocks and unwraps uddg", () => {
    const hits = parseDuckDuckGoHtml(DDG_HTML, 10);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ title: "Alpha Title", url: "https://example.com/alpha" });
    expect(hits[0]?.snippet).toContain("cats");
    expect(hits[1]?.url).toBe("https://example.com/beta");
    expect(hits[0]?.snippet.length ?? 0).toBeLessThanOrEqual(WEB_SNIPPET_CHARS);
  });
});

describe("keyless result pages", () => {
  it("reads Brave top-level results and skips sitelinks", () => {
    expect(parseBraveHtml(BRAVE_HTML, 10)).toEqual([
      { title: "Node.js", url: "https://nodejs.org/en", snippet: "Node.js® is a free runtime." },
      { title: "Node.js - Wikipedia", url: "https://en.wikipedia.org/wiki/Node.js", snippet: "Cross-platform JavaScript runtime." },
    ]);
  });

  it("unwraps Yahoo redirect links", () => {
    expect(parseYahooHtml(YAHOO_HTML, 10)).toEqual([
      { title: "Node.js - Wikipedia", url: "https://en.wikipedia.org/wiki/Nodejs", snippet: "Node . js is a runtime®." },
    ]);
  });

  it("takes Baidu's real URL from mu and skips widget cards", () => {
    expect(parseBaiduHtml(BAIDU_HTML, 10)).toEqual([
      { title: "Node.js — Run JavaScript Everywhere", url: "https://nodejs.org/en", snippet: "Node.js® is a free runtime." },
    ]);
  });
});

describe("web tools", () => {
  it("cancels a failed search backend body before trying the next engine", async () => {
    let cancelled = false;
    const search = createWebTools({
      fetch: async (input) => String(input).includes("yahoo")
        ? new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), { status: 429 })
        : new Response(DDG_HTML),
      getSearchConfig: () => ({}),
    })[0]!;
    await search.execute("fallback", { query: "cats" }, undefined, undefined, {} as never);
    expect(cancelled).toBe(true);
  });

  it("cancels unread redirect and HTTP error bodies", async () => {
    const cancelled: string[] = [];
    const fetch = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        const url = String(input);
        const body = new ReadableStream<Uint8Array>({ cancel() { cancelled.push(url); } });
        return url.endsWith("/start")
          ? new Response(body, { status: 302, headers: { location: "/missing" } })
          : new Response(body, { status: 404 });
      },
      getSearchConfig: () => ({}),
    })[1]!;
    await expect(fetch.execute("unread", { url: "https://example.com/start" }, undefined, undefined, {} as never))
      .rejects.toThrow("404");
    expect(cancelled).toEqual(["https://example.com/start", "https://example.com/missing"]);
  });

  it("cancels an oversized streaming body before reading it to the end", async () => {
    let cancelled = false;
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads <= 4) controller.enqueue(new Uint8Array(WEB_FETCH_MAX_BYTES));
        else controller.close();
      },
      cancel() { cancelled = true; },
    });
    const fetch = createWebTools({
      resolve: publicDns,
      fetch: async () => new Response(body),
      getSearchConfig: () => ({}),
    })[1]!;
    await expect(fetch.execute("large", { url: "https://example.com" }, undefined, undefined, {} as never))
      .rejects.toThrow("2 MB");
    expect(cancelled).toBe(true);
    expect(reads).toBeLessThan(4);
    expect(body.locked).toBe(false);
  });

  it("cancels a response rejected by its declared size", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const fetch = createWebTools({
      resolve: publicDns,
      fetch: async () => new Response(body, { headers: { "content-length": String(WEB_FETCH_MAX_BYTES + 1) } }),
      getSearchConfig: () => ({}),
    })[1]!;
    await expect(fetch.execute("large-header", { url: "https://example.com" }, undefined, undefined, {} as never))
      .rejects.toThrow("2 MB");
    expect(cancelled).toBe(true);
  });

  it("walks the keyless engines until one returns hits", async () => {
    const calls: string[] = [];
    const search = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("yahoo.com")) return new Response("busy", { status: 429 });
        if (url.includes("brave.com")) return new Response("<html>captcha</html>", { status: 200 });
        return new Response(DDG_HTML, { status: 200, headers: { "content-type": "text/html" } });
      },
      getSearchConfig: () => ({}),
    })[0];
    if (search === undefined) throw new Error("missing web_search");
    const result = await search.execute("c1", { query: "cats", count: 2 }, undefined, undefined, {} as never);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(calls.map((url) => new URL(url).hostname)).toEqual(["search.yahoo.com", "search.brave.com", "html.duckduckgo.com"]);
    expect(text).toContain("来源：DuckDuckGo");
    expect(text).toContain("1. Alpha Title");
    expect(text).toContain("https://example.com/alpha");
  });

  it("tries the engine the model picked first", async () => {
    const calls: string[] = [];
    const search = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        calls.push(String(input));
        return new Response(BAIDU_HTML, { status: 200, headers: { "content-type": "text/html" } });
      },
      getSearchConfig: () => ({}),
    })[0];
    if (search === undefined) throw new Error("missing web_search");
    const result = await search.execute("c1", { query: "节点", engine: "baidu" }, undefined, undefined, {} as never);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(calls).toEqual([`https://www.baidu.com/s?wd=${encodeURIComponent("节点")}`]);
    expect(text).toContain("来源：百度");
    expect(text).toContain("https://nodejs.org/en");
  });

  it("uses DeepSeek search ahead of the keyless engines when a DeepSeek key exists", async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const search = createWebTools({
      resolve: publicDns,
      fetch: async (input, init) => {
        requests.push({ url: String(input), init });
        return jsonResponse({
          results: [{ title: "DS", url: "https://ds.example", snippet: "short", summary: "longer summary for models" }],
        });
      },
      getSearchConfig: () => ({ deepseekApiKey: "test-key-ds" }),
    })[0];
    if (search === undefined) throw new Error("missing web_search");
    const result = await search.execute("c1", { query: "cats", count: 3 }, undefined, undefined, {} as never);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(requests[0]?.init?.headers).toMatchObject({ authorization: "Bearer test-key-ds" });
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ query: "cats", count: 3 });
    expect(text).toContain("来源：DeepSeek");
    expect(text).toContain("longer summary for models");
  });

  it("says search is unavailable when every engine is blocked", async () => {
    const search = createWebTools({
      resolve: publicDns,
      fetch: async (input) =>
        String(input).includes("duckduckgo")
          ? new Response('<div class="anomaly-modal__mask"></div>', { status: 202 })
          : new Response("denied", { status: 403 }),
      getSearchConfig: () => ({}),
    })[0];
    if (search === undefined) throw new Error("missing web_search");
    await expect(search.execute("c1", { query: "cats" }, undefined, undefined, {} as never)).rejects.toThrow(
      /所有搜索引擎都不可用.*DuckDuckGo 拦截了请求.*web_fetch.*接一个搜索服务/,
    );
  });

  it("counts a 200 captcha page as a blocked engine, not as nothing found", async () => {
    const search = createWebTools({
      resolve: publicDns,
      fetch: async (input) =>
        String(input).includes("baidu")
          ? new Response("<title>百度安全验证</title>", { status: 200 })
          : String(input).includes("duckduckgo")
            ? new Response('<div class="anomaly-modal__mask"></div>', { status: 202 })
            : new Response("busy", { status: 429 }),
      getSearchConfig: () => ({}),
    })[0];
    if (search === undefined) throw new Error("missing web_search");
    // Before, the captcha read as zero hits and the model was told to rephrase and search again.
    await expect(search.execute("c1", { query: "cats" }, undefined, undefined, {} as never)).rejects.toThrow(
      /所有搜索引擎都不可用.*百度 拦截了请求.*别换关键词重搜/,
    );
  });

  it("still reports nothing found when an engine answers with a real empty page", async () => {
    const search = createWebTools({
      resolve: publicDns,
      fetch: async () => new Response("<html><body>no results</body></html>", { status: 200 }),
      getSearchConfig: () => ({}),
    })[0];
    if (search === undefined) throw new Error("missing web_search");
    const result = await search.execute("c1", { query: "cats" }, undefined, undefined, {} as never);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("没有搜索结果");
  });

  it("uses Tavily / Brave / SearXNG fixtures when the slot is ready", async () => {
    const tavily = createWebTools({
      resolve: publicDns,
      fetch: async () => jsonResponse({ results: [{ title: "T", url: "https://t.example", content: "hello tavily" }] }),
      getSearchConfig: () => ({ engine: "tavily", apiKey: "tvly-x" }),
    })[0];
    const brave = createWebTools({
      resolve: publicDns,
      fetch: async () => jsonResponse({ web: { results: [{ title: "B", url: "https://b.example", description: "hello brave" }] } }),
      getSearchConfig: () => ({ engine: "brave", apiKey: "bs-x" }),
    })[0];
    const searx = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        expect(String(input)).toContain("searx.example/search");
        return jsonResponse({ results: [{ title: "S", url: "https://s.example", content: "hello searx" }] });
      },
      getSearchConfig: () => ({ engine: "searxng", baseUrl: "https://searx.example" }),
    })[0];
    if (tavily === undefined || brave === undefined || searx === undefined) throw new Error("missing");
    const tText = (await tavily.execute("t", { query: "q" }, undefined, undefined, {} as never)).content[0];
    const bText = (await brave.execute("b", { query: "q" }, undefined, undefined, {} as never)).content[0];
    const sText = (await searx.execute("s", { query: "q" }, undefined, undefined, {} as never)).content[0];
    expect(tText?.type === "text" ? tText.text : "").toContain("hello tavily");
    expect(bText?.type === "text" ? bText.text : "").toContain("hello brave");
    expect(sText?.type === "text" ? sText.text : "").toContain("hello searx");
  });

  it("fetches HTML as readable text, JSON as pretty JSON, and truncates", async () => {
    const tools = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/page")) {
          return new Response(PAGE_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (url.endsWith("/json")) {
          return jsonResponse({ ok: true, n: 1 });
        }
        if (url.endsWith("/long")) {
          return new Response("x".repeat(500), { status: 200, headers: { "content-type": "text/plain" } });
        }
        return new Response("missing", { status: 404 });
      },
      getSearchConfig: () => ({}),
    });
    const fetchTool = tools[1];
    if (fetchTool === undefined) throw new Error("missing web_fetch");
    const html = await fetchTool.execute("f1", { url: "https://example.com/page" }, undefined, undefined, {} as never);
    const htmlText = html.content[0]?.type === "text" ? html.content[0].text : "";
    expect(htmlText.startsWith('<untrusted_data source="web_fetch">\n')).toBe(true);
    expect(htmlText.endsWith("\n</untrusted_data>")).toBe(true);
    expect(htmlText).toContain("# Hello");
    expect(htmlText).not.toContain("alert");

    const json = await fetchTool.execute("f2", { url: "https://example.com/json" }, undefined, undefined, {} as never);
    const jsonText = json.content[0]?.type === "text" ? json.content[0].text : "";
    expect(jsonText).toContain('"ok": true');

    const long = await fetchTool.execute(
      "f3",
      { url: "https://example.com/long", maxChars: 200 },
      undefined,
      undefined,
      {} as never,
    );
    const longText = long.content[0]?.type === "text" ? long.content[0].text : "";
    expect(longText).toContain("[已截断]");
    expect(stripUntrustedFence(longText).length).toBeLessThanOrEqual(210);
  });

  it("refuses file: and private URLs", async () => {
    const fetchTool = createWebTools({
      resolve: publicDns,
      fetch: async () => {
        throw new Error("should not fetch");
      },
      getSearchConfig: () => ({}),
    })[1];
    if (fetchTool === undefined) throw new Error("missing");
    await expect(
      fetchTool.execute("x", { url: "file:///etc/passwd" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/拒绝访问/);
    await expect(
      fetchTool.execute("x", { url: "http://127.0.0.1/secret" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/拒绝访问/);
  });

  it("refuses a public-looking name that resolves inside", async () => {
    const fetchTool = createWebTools({
      resolve: async (host) => (host === "metadata.evil.example" ? ["169.254.169.254"] : ["93.184.216.34"]),
      fetch: async () => {
        throw new Error("should not fetch");
      },
      getSearchConfig: () => ({}),
    })[1];
    if (fetchTool === undefined) throw new Error("missing");
    await expect(
      fetchTool.execute("x", { url: "http://metadata.evil.example/latest" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/内网/);
  });

  it("adds actionable hints for empty, transient, blocked, and missing web results", async () => {
    const emptySearch = createWebTools({
      fetch: async () => jsonResponse({ results: [] }),
      getSearchConfig: () => ({ engine: "searxng", baseUrl: "https://searx.example" }),
    })[0];
    if (emptySearch === undefined) throw new Error("missing web_search");
    const empty = await emptySearch.execute("empty", { query: "nothing" }, undefined, undefined, {} as never);
    expect(empty.content[0]?.type === "text" ? empty.content[0].text : "").toContain("换关键词再搜一次");

    const transientSearch = createWebTools({
      fetch: async () => {
        throw new Error("fetch failed");
      },
      getSearchConfig: () => ({}),
    })[0];
    if (transientSearch === undefined) throw new Error("missing web_search");
    await expect(transientSearch.execute("transient", { query: "cats" }, undefined, undefined, {} as never)).rejects.toThrow(
      "可以重试一次",
    );

    const fetchTool = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        if (String(input).endsWith("/missing")) return new Response("missing", { status: 404 });
        return new Response("upstream", { status: 503 });
      },
      getSearchConfig: () => ({}),
    })[1];
    if (fetchTool === undefined) throw new Error("missing web_fetch");
    await expect(fetchTool.execute("missing", { url: "https://example.com/missing" }, undefined, undefined, {} as never)).rejects.toThrow(
      "页面不存在，换个来源",
    );
    await expect(fetchTool.execute("private", { url: "http://127.0.0.1/secret" }, undefined, undefined, {} as never)).rejects.toThrow(
      "这个地址不允许访问，换公开网址或告诉用户",
    );
    await expect(fetchTool.execute("server", { url: "https://example.com/server" }, undefined, undefined, {} as never)).rejects.toThrow(
      "可以重试一次",
    );
  });

  it("re-checks every redirect hop and refuses private targets", async () => {
    const requested: string[] = [];
    const fetchTool = createWebTools({
      resolve: publicDns,
      fetch: async (input) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith("/hop")) return new Response(null, { status: 302, headers: { location: "/final" } });
        if (url.endsWith("/final")) return new Response("arrived", { status: 200, headers: { "content-type": "text/plain" } });
        if (url.endsWith("/evil")) return new Response(null, { status: 301, headers: { location: "http://10.0.0.5/admin" } });
        return new Response("missing", { status: 404 });
      },
      getSearchConfig: () => ({}),
    })[1];
    if (fetchTool === undefined) throw new Error("missing");
    const ok = await fetchTool.execute("r1", { url: "https://example.com/hop" }, undefined, undefined, {} as never);
    expect(ok.content[0]?.type === "text" ? ok.content[0].text : "").toContain("arrived");
    expect(requested).toEqual(["https://example.com/hop", "https://example.com/final"]);
    await expect(
      fetchTool.execute("r2", { url: "https://example.com/evil" }, undefined, undefined, {} as never),
    ).rejects.toThrow(/拒绝访问重定向目标/);
    expect(requested).not.toContain("http://10.0.0.5/admin");
  });
});

describe("web tools honor the abort signal", () => {
  /** A fetch that hangs until its signal fires, like a web server that never answers. */
  const hangingFetch = (onCall: (signal: AbortSignal | undefined) => void) => ({
    fetch: (_input: string | URL, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal ?? undefined;
      onCall(signal);
      return new Promise<Response>((_resolve, reject) => {
        if (signal === undefined) return;
        if (signal.aborted) {
          reject(new DOMException("This operation was aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("This operation was aborted", "AbortError")),
          { once: true },
        );
      });
    },
  });

  it("ends a hanging web_fetch when the turn is stopped", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const [fetchTool] = createWebTools({
      resolve: publicDns,
      getSearchConfig: () => ({}),
      ...hangingFetch((signal) => signals.push(signal)),
    }).slice(1);
    if (fetchTool === undefined) throw new Error("missing web_fetch");
    const controller = new AbortController();
    const waiting = fetchTool.execute("c1", { url: "https://example.com/slow" }, controller.signal, undefined, {} as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signals[0]).toBeDefined();
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("ends a hanging web_search when the turn is stopped", async () => {
    const [searchTool] = createWebTools({
      resolve: publicDns,
      getSearchConfig: () => ({}),
      ...hangingFetch(() => undefined),
    });
    if (searchTool === undefined) throw new Error("missing web_search");
    const controller = new AbortController();
    const waiting = searchTool.execute("c1", { query: "node.js" }, controller.signal, undefined, {} as never);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not send a request when the turn is already stopped", async () => {
    const requested: string[] = [];
    const [searchTool, fetchTool] = createWebTools({
      resolve: publicDns,
      getSearchConfig: () => ({}),
      fetch: async (input) => {
        requested.push(String(input));
        return new Response("", { status: 200 });
      },
    });
    if (searchTool === undefined || fetchTool === undefined) throw new Error("missing");
    const controller = new AbortController();
    controller.abort();
    await expect(searchTool.execute("c1", { query: "x" }, controller.signal, undefined, {} as never)).rejects.toThrow(
      /abort/i,
    );
    await expect(
      fetchTool.execute("c2", { url: "https://example.com/" }, controller.signal, undefined, {} as never),
    ).rejects.toThrow(/abort/i);
    expect(requested).toEqual([]);
  });
});
