import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalServer } from "./server.js";

const stubServer = (loginLine: string): string => `import { createServer } from "node:http";
const server = createServer((request, response) => {
  if (request.url === "/api/v1/auth/state") { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); return; }
  response.writeHead(404); response.end();
});
server.listen(Number(process.env.PIBOT_PORT), "127.0.0.1", () => console.log(${JSON.stringify(loginLine)}));
process.once("SIGTERM", () => server.close(() => process.exit(0)));
`;

describe("local server lifecycle", () => {
  it("releases a timed-out child so startup can be retried", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-server-"));
    const entry = join(dir, "stub.mjs");
    writeFileSync(entry, 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));');
    const server = new LocalServer();
    const options = { userDataDir: dir, serverEntry: entry, webDir: dir, cwd: dir, executable: process.execPath, readyTimeoutMs: 100 };
    try {
      await expect(server.start(options)).rejects.toThrow("启动超时");
      expect(server.process).toBeNull();
      writeFileSync(entry, stubServer("ready"));
      await expect(server.start({ ...options, readyTimeoutMs: 5000 })).resolves.toHaveProperty("baseUrl");
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("handles a missing executable without an unhandled child error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-server-"));
    const server = new LocalServer();
    try {
      await expect(server.start({ userDataDir: dir, serverEntry: "unused", webDir: dir, cwd: dir, executable: join(dir, "missing"), readyTimeoutMs: 500 })).rejects.toThrow("ENOENT");
      expect(server.process).toBeNull();
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("uses the local login URL printed by the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-server-"));
    const entry = join(dir, "stub.mjs");
    writeFileSync(entry, stubServer("PIBOT_LOCAL_LOGIN_URL=http://127.0.0.1:1/local-login"));
    const server = new LocalServer();
    try {
      const result = await server.start({ userDataDir: dir, serverEntry: entry, webDir: dir, cwd: dir, executable: process.execPath, readyTimeoutMs: 5000 });
      expect(result.loginUrl).toBe("http://127.0.0.1:1/local-login");
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("falls back to the base URL when the line is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-server-"));
    const entry = join(dir, "stub.mjs");
    writeFileSync(entry, stubServer("ready"));
    const server = new LocalServer();
    try {
      const result = await server.start({ userDataDir: dir, serverEntry: entry, webDir: dir, cwd: dir, executable: process.execPath, readyTimeoutMs: 5000 });
      expect(result.loginUrl).toBeUndefined();
      expect(result.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("keeps the login token out of the log lines shown on the crash page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-server-"));
    const entry = join(dir, "stub.mjs");
    writeFileSync(entry, stubServer("PIBOT_LOCAL_LOGIN_URL=http://127.0.0.1:1/local-login?token=secret"));
    const server = new LocalServer();
    try {
      await server.start({ userDataDir: dir, serverEntry: entry, webDir: dir, cwd: dir, executable: process.execPath, readyTimeoutMs: 5000 });
      expect(server.lastLogLines).not.toContain("secret");
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("keeps the login token out of the log file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-server-"));
    const entry = join(dir, "stub.mjs");
    writeFileSync(entry, stubServer("server ready\nPIBOT_LOCAL_LOGIN_URL=http://127.0.0.1:1/local-login?token=secret"));
    const server = new LocalServer();
    try {
      await server.start({ userDataDir: dir, serverEntry: entry, webDir: dir, cwd: dir, executable: process.execPath, readyTimeoutMs: 5000 });
      await server.stop();
      const log = readFileSync(join(dir, "logs", "server.log"), "utf8");
      expect(log).toContain("server ready");
      expect(log).not.toContain("PIBOT_LOCAL_LOGIN_URL");
      expect(log).not.toContain("secret");
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
