import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerWebApp, resolveWebFile } from "./static.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeWebDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-web-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>pibot</title>");
  writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(join(dir, "manifest.webmanifest"), "{}");
  return dir;
}

async function makeApp(webDir: string): Promise<FastifyInstance> {
  const app = Fastify();
  cleanups.push(() => app.close());
  app.get("/api/v1/bots", async () => ({ bots: [] }));
  await registerWebApp(app, { webDir });
  return app;
}

describe("web app serving", () => {
  it("serves hashed assets as immutable and index.html as no-cache", async () => {
    const app = await makeApp(makeWebDir());
    const asset = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["content-type"]).toContain("text/javascript");
    expect(asset.headers["cache-control"]).toContain("immutable");
    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["cache-control"]).toBe("no-cache");
    expect(index.body).toContain("<title>pibot</title>");
    expect(index.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(index.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(asset.headers["content-security-policy"]).toBeUndefined();
    const manifest = await app.inject({ method: "GET", url: "/manifest.webmanifest" });
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");
    expect(manifest.headers["cache-control"]).toBe("no-cache");
  });

  it("allows an inline script by its own hash and nothing more", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-web-inline-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const inline = '\n  try { var pref = localStorage.getItem("pibot.theme"); } catch (e) {}\n';
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head><script>${inline}</script>` +
        `<script type="module" src="/assets/app-abc123.js"></script></head><body></body></html>`,
    );
    const app = await makeApp(dir);
    const index = await app.inject({ method: "GET", url: "/" });
    const csp = String(index.headers["content-security-policy"]);
    const hash = createHash("sha256").update(inline, "utf8").digest("base64");
    expect(csp).toContain(`script-src 'self' 'sha256-${hash}'`);
    // The bundled script is allowed by 'self'; only the inline one needs a hash.
    expect(csp.match(/sha256-/g)).toHaveLength(1);
  });

  it("falls back to index.html for SPA routes but not for missing files", async () => {
    const app = await makeApp(makeWebDir());
    const route = await app.inject({ method: "GET", url: "/settings/bots?x=1" });
    expect(route.statusCode).toBe(200);
    expect(route.body).toContain("pibot");
    const missing = await app.inject({ method: "GET", url: "/assets/nope.js" });
    expect(missing.statusCode).toBe(404);
  });

  it("keeps API routes and returns JSON 404 for unknown API paths", async () => {
    const app = await makeApp(makeWebDir());
    const bots = await app.inject({ method: "GET", url: "/api/v1/bots" });
    expect(bots.json()).toEqual({ bots: [] });
    const unknown = await app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "not_found" });
  });

  it("never serves files outside the web dir", async () => {
    const dir = makeWebDir();
    expect(resolveWebFile(dir, "/../../etc/passwd")).toBeUndefined();
    expect(resolveWebFile(dir, "/%2e%2e/%2e%2e/etc/passwd")).toBeUndefined();
    expect(resolveWebFile(dir, "/assets/%00x")).toBeUndefined();
    const app = await makeApp(dir);
    const traversal = await app.inject({ method: "GET", url: "/%2e%2e/%2e%2e/etc/hosts" });
    expect(traversal.body).not.toContain("localhost");
  });

  it("does not serve compressed sidecars that point outside the web directory", async () => {
    const dir = makeWebDir();
    const outside = mkdtempSync(join(tmpdir(), "pibot-web-secret-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const secret = join(outside, "secrets.json");
    writeFileSync(secret, "private-secret");
    symlinkSync(secret, join(dir, "assets", "app-abc123.js.br"));
    const app = await makeApp(dir);
    const response = await app.inject({ method: "GET", url: "/assets/app-abc123.js", headers: { "accept-encoding": "br" } });
    expect(response.body).toBe("console.log(1)");
    expect(response.headers["content-encoding"]).toBeUndefined();
  });


  it("sends the best build-time compressed copy the browser accepts", async () => {
    const dir = makeWebDir();
    writeFileSync(join(dir, "assets", "app-abc123.js.br"), "BR");
    writeFileSync(join(dir, "assets", "app-abc123.js.gz"), "GZ");
    const app = await makeApp(dir);
    const get = (acceptEncoding?: string) =>
      app.inject({
        method: "GET",
        url: "/assets/app-abc123.js",
        headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding },
      });

    const br = await get("gzip, deflate, br");
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.headers["content-type"]).toContain("text/javascript");
    expect(br.headers["vary"]).toBe("accept-encoding");
    expect(br.headers["cache-control"]).toContain("immutable");
    expect(br.body).toBe("BR");

    const gzip = await get("gzip, br;q=0");
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(gzip.body).toBe("GZ");

    const plain = await get();
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers["vary"]).toBe("accept-encoding");
    expect(plain.body).toBe("console.log(1)");

    const index = await app.inject({ method: "GET", url: "/", headers: { "accept-encoding": "br" } });
    expect(index.headers["content-encoding"]).toBeUndefined();
  });

  it("returns 304 Not Modified when If-None-Match matches the cached ETag", async () => {
    const dir = makeWebDir();
    writeFileSync(join(dir, "assets", "app-abc123.js.br"), "BR");
    const app = await makeApp(dir);

    const firstIndex = await app.inject({ method: "GET", url: "/" });
    expect(firstIndex.statusCode).toBe(200);
    const indexEtag = firstIndex.headers["etag"];
    expect(typeof indexEtag).toBe("string");

    const notModifiedIndex = await app.inject({
      method: "GET",
      url: "/",
      headers: { "if-none-match": String(indexEtag) },
    });
    expect(notModifiedIndex.statusCode).toBe(304);
    expect(notModifiedIndex.body).toBe("");
    expect(notModifiedIndex.headers["content-security-policy"]).toContain("script-src 'self'");

    const firstAsset = await app.inject({
      method: "GET",
      url: "/assets/app-abc123.js",
      headers: { "accept-encoding": "br" },
    });
    const assetEtag = firstAsset.headers["etag"];
    expect(assetEtag).toBeDefined();

    const notModifiedAsset = await app.inject({
      method: "GET",
      url: "/assets/app-abc123.js",
      headers: { "accept-encoding": "br", "if-none-match": `W/${String(assetEtag)}` },
    });
    expect(notModifiedAsset.statusCode).toBe(304);
    expect(notModifiedAsset.body).toBe("");
  });

  it("explains when the web UI has not been built", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-noweb-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const app = await makeApp(dir);
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain("pnpm build");
  });
});
