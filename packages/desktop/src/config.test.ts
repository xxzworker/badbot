import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDesktopConfig, parseLocalLoginUrl, saveDesktopConfig, validateRemoteUrl } from "./config.js";
import { pickFreePort } from "./server.js";

describe("desktop config", () => {
  it("restores a narrow window allowed by the desktop minimum size", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-"));
    try {
      const file = join(dir, "desktop.json");
      const bounds = { width: 480, height: 700, x: 20, y: 40 };
      saveDesktopConfig(file, { bounds });
      expect(loadDesktopConfig(file).bounds).toEqual(bounds);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves and loads a mode config", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-"));
    try {
      const file = join(dir, "desktop.json");
      saveDesktopConfig(file, { mode: "remote", remoteUrl: "https://example.com", launchMinimized: true });
      expect(loadDesktopConfig(file)).toEqual({ mode: "remote", remoteUrl: "https://example.com", launchMinimized: true });
      expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toMatchObject({ mode: "remote" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates HTTPS and local HTTP URLs", () => {
    expect(validateRemoteUrl("https://example.com/pibot/")).toMatchObject({ valid: true, url: "https://example.com/pibot" });
    expect(validateRemoteUrl("http://127.0.0.1:8787")).toMatchObject({ valid: true, warning: expect.any(String) });
    expect(validateRemoteUrl("http://example.com").valid).toBe(false);
    expect(validateRemoteUrl("ftp://example.com").valid).toBe(false);
  });

  it("parses the local login URL line", () => {
    expect(parseLocalLoginUrl("ready\nPIBOT_LOCAL_LOGIN_URL=http://127.0.0.1:8787/local-login\n")).toBe("http://127.0.0.1:8787/local-login");
    expect(parseLocalLoginUrl("ready\n")).toBeUndefined();
  });

  it("picks a free loopback port", async () => {
    const port = await pickFreePort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65535);
  });

  it("reuses the preferred port when free and falls back when taken", async () => {
    const port = await pickFreePort();
    expect(await pickFreePort("127.0.0.1", port)).toBe(port);
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen({ host: "127.0.0.1", port }, () => resolve()));
    try {
      const other = await pickFreePort("127.0.0.1", port);
      expect(other).not.toBe(port);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it("keeps a valid local port and drops a bad one", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-desktop-"));
    try {
      const file = join(dir, "desktop.json");
      saveDesktopConfig(file, { mode: "local", localPort: 40123 });
      expect(loadDesktopConfig(file).localPort).toBe(40123);
      writeFileSync(file, JSON.stringify({ mode: "local", localPort: 99999 }));
      expect(loadDesktopConfig(file).localPort).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
