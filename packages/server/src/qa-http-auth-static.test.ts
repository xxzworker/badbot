/**
 * qa-http-auth (static half): what the single-page-app handler may serve.
 * Task: static HTTP-auth coverage.
 *
 * The traversal and API-404 cases live in static.test.ts; this file adds the
 * hidden-file, symlink and directory cases the sweep in qa-http-auth.test.ts
 * does not cover.
 */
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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A web dir with the files a real Vite build has, plus the ones it must never serve. */
function webDir(): string {
  const dir = tempDir("pibot-qa-static-");
  mkdirSync(join(dir, "assets"));
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>pibot</title>");
  writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(join(dir, "nested", "note.txt"), "inside");
  writeFileSync(join(dir, ".env"), "PIBOT_TOKEN=do-not-serve");
  writeFileSync(join(dir, ".git"), "gitdir: /tmp/somewhere");
  writeFileSync(join(dir, "assets", ".hidden.js"), "console.log('hidden')");
  return dir;
}

async function makeApp(webDirPath: string): Promise<FastifyInstance> {
  const app = Fastify();
  cleanups.push(() => app.close());
  await registerWebApp(app, { webDir: webDirPath });
  return app;
}

async function get(app: FastifyInstance, url: string): Promise<{ status: number; body: string }> {
  const response = await app.inject({ method: "GET", url });
  return { status: response.statusCode, body: response.body };
}

describe("static web app", () => {
  it("never serves a hidden file or a hidden directory", async () => {
    const dir = webDir();
    expect(resolveWebFile(dir, "/.env")).toBeUndefined();
    expect(resolveWebFile(dir, "/assets/.hidden.js")).toBeUndefined();
    const app = await makeApp(dir);
    for (const url of ["/.env", "/.git", "/assets/.hidden.js"]) {
      const response = await get(app, url);
      expect(response.body, url).not.toContain("PIBOT_TOKEN");
      expect(response.body, url).not.toContain("gitdir");
      expect(response.body, url).not.toContain("hidden");
      // An extensionless hidden path falls back to the app shell, which is harmless.
      expect([200, 404], url).toContain(response.status);
    }
  });

  it("does not follow a symlink out of the web dir", async () => {
    const outside = tempDir("pibot-qa-static-outside-");
    writeFileSync(join(outside, "secret.txt"), "outside-secret");
    const dir = webDir();
    symlinkSync(join(outside, "secret.txt"), join(dir, "leak.txt"));
    symlinkSync(outside, join(dir, "leakdir"));
    expect(resolveWebFile(dir, "/leak.txt")).toBeUndefined();
    expect(resolveWebFile(dir, "/leakdir/secret.txt")).toBeUndefined();
    const app = await makeApp(dir);
    for (const url of ["/leak.txt", "/leakdir/secret.txt"]) {
      const response = await get(app, url);
      expect(response.body, url).not.toContain("outside-secret");
    }
  });

  it("still serves the build when the web dir itself is reached through a symlink", async () => {
    const real = webDir();
    const link = tempDir("pibot-qa-static-link-");
    const linked = join(link, "dist");
    symlinkSync(real, linked);
    const app = await makeApp(linked);
    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["cache-control"]).toBe("no-cache");
    const asset = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect(asset.body).toBe("console.log(1)");
    expect(resolveWebFile(linked, "/nested/note.txt")).toBeDefined();
  });

  it("lists nothing: a directory request gets the app shell", async () => {
    const dir = webDir();
    const app = await makeApp(dir);
    for (const url of ["/assets", "/assets/", "/nested", "/nested/"]) {
      const response = await get(app, url);
      expect(response.status, url).toBe(200);
      expect(response.body, url).toContain("<title>pibot</title>");
      expect(response.body, url).not.toContain("app-abc123.js");
      expect(response.body, url).not.toContain("note.txt");
    }
    expect(resolveWebFile(dir, "/assets")).toBeUndefined();
  });

  it("answers an encoded traversal with the app shell, never with a file from outside", async () => {
    const dir = webDir();
    const app = await makeApp(dir);
    for (const url of [
      "/../../etc/passwd",
      "/%2e%2e/%2e%2e/etc/passwd",
      "/..%2f..%2fetc%2fpasswd",
      "/assets/../../../../etc/passwd",
      "//etc/passwd",
      "/nested/..%00/../../etc/hosts",
    ]) {
      const response = await get(app, url);
      expect(response.body, url).not.toContain("root:");
      expect(response.body, url).not.toContain("localhost");
    }
    expect(resolveWebFile(dir, "/..%2f..%2fetc%2fpasswd")).toBeUndefined();
    expect(resolveWebFile(dir, "/nested/%00")).toBeUndefined();
  });

  it("keeps the API prefix free of the app shell and of the build's own files", async () => {
    const dir = webDir();
    const app = await makeApp(dir);
    for (const url of ["/api/v1", "/api/v1/nope", "/api/v1/assets/app-abc123.js", "/ws"]) {
      const response = await get(app, url);
      expect(response.status, url).toBe(404);
      expect(response.body, url).toContain("not_found");
      expect(response.body, url).not.toContain("<title>pibot</title>");
    }
  });

  it("still sends a missing built file as a plain 404, not the shell", async () => {
    const app = await makeApp(webDir());
    const response = await app.inject({ method: "GET", url: "/assets/missing-zzz.js" });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("<title>pibot</title>");
  });
});
