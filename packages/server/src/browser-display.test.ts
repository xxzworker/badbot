import { describe, expect, it } from "vitest";
import { createBrowserScreen, startBrowserDisplay, xauthorityEntry, type BrowserDisplay, type BrowserDisplayStart } from "./browser-display.js";

function fakeDisplay(): BrowserDisplay & { kill(): void; stopped: number } {
  let alive = true;
  const display = {
    env: { DISPLAY: ":7", XAUTHORITY: "/tmp/x/Xauthority" },
    size: { width: 1280, height: 800 },
    socket: (mode: "view" | "control") => `/tmp/x/${mode}.sock`,
    alive: () => alive,
    stop: async () => {
      alive = false;
      display.stopped += 1;
    },
    kill: () => {
      alive = false;
    },
    stopped: 0,
  };
  return display;
}

describe("xauthorityEntry", () => {
  it("writes one cookie for any address and display, as libXau reads it", () => {
    const cookie = Buffer.alloc(16, 7);
    const entry = xauthorityEntry(cookie);
    expect(entry.readUInt16BE(0)).toBe(0xffff);
    expect(entry.readUInt16BE(2)).toBe(0);
    expect(entry.readUInt16BE(4)).toBe(0);
    expect(entry.readUInt16BE(6)).toBe(18);
    expect(entry.subarray(8, 26).toString()).toBe("MIT-MAGIC-COOKIE-1");
    expect(entry.readUInt16BE(26)).toBe(16);
    expect(entry.subarray(28)).toEqual(cookie);
  });
});

describe("startBrowserDisplay", () => {
  it("says the screen is Linux only elsewhere", async () => {
    expect(await startBrowserDisplay({ dir: "/nonexistent", platform: "darwin" })).toEqual({
      ok: false,
      reason: "浏览器画面只在 Linux 服务器上可用",
    });
  });
});

describe("createBrowserScreen", () => {
  const playwright = { args: ["-y", "@playwright/mcp@0.0.83", "--headless", "--browser", "chromium"] };

  it("runs the browser headed on the screen, and leaves other servers alone", async () => {
    const display = fakeDisplay();
    const screen = createBrowserScreen({ start: async () => ({ ok: true, display }) });
    expect(await screen.launchFor({ args: ["notes-mcp"] })).toBeUndefined();
    expect(screen.display()).toBeUndefined();
    expect(await screen.launchFor(playwright)).toEqual({
      args: ["-y", "@playwright/mcp@0.0.83", "--browser", "chromium"],
      env: { DISPLAY: ":7", XAUTHORITY: "/tmp/x/Xauthority" },
    });
    expect(screen.display()).toBe(display);
    await screen.stop();
    expect(display.stopped).toBe(1);
  });

  it("keeps the browser headless without a screen, and says why", async () => {
    const screen = createBrowserScreen({ start: async () => ({ ok: false, reason: "服务器没有装 Xvfb 和 x11vnc" }) });
    expect(await screen.launchFor(playwright)).toBeUndefined();
    expect(screen.unavailable()).toBe("服务器没有装 Xvfb 和 x11vnc");
    const off = createBrowserScreen({ enabled: false, start: async () => Promise.reject(new Error("must not start")) });
    expect(await off.launchFor(playwright)).toBeUndefined();
  });

  it("keeps Playwright's screenshots out of the workspace, bounded, with a screen or without", async () => {
    const output = { PLAYWRIGHT_MCP_OUTPUT_DIR: "/data/browser-output", PLAYWRIGHT_MCP_OUTPUT_MAX_SIZE: String(50 * 1024 * 1024) };
    const headless = createBrowserScreen({ outputDir: "/data/browser-output", start: async () => ({ ok: false, reason: "不是 Linux" }) });
    expect(await headless.launchFor(playwright)).toEqual({ args: playwright.args, env: output });
    expect(await headless.launchFor({ args: ["notes-mcp"] })).toBeUndefined();
    const headed = createBrowserScreen({ outputDir: "/data/browser-output", start: async () => ({ ok: true, display: fakeDisplay() }) });
    expect((await headed.launchFor(playwright))?.env).toEqual({ ...output, DISPLAY: ":7", XAUTHORITY: "/tmp/x/Xauthority" });
  });

  it("starts a new screen once the old one died, and only one at a time", async () => {
    const displays: Array<ReturnType<typeof fakeDisplay>> = [];
    const start = async (): Promise<BrowserDisplayStart> => {
      const display = fakeDisplay();
      displays.push(display);
      return { ok: true, display };
    };
    const screen = createBrowserScreen({ start });
    await Promise.all([screen.ensure(), screen.ensure()]);
    expect(displays).toHaveLength(1);
    displays[0]?.kill();
    expect(screen.display()).toBeUndefined();
    await screen.ensure();
    expect(displays).toHaveLength(2);
    expect(screen.display()).toBe(displays[1]);
    expect(displays[0]?.stopped).toBe(1);
  });

  it("waits for a pending start and stops its display during shutdown", async () => {
    const display = fakeDisplay();
    let finish: ((result: BrowserDisplayStart) => void) | undefined;
    const screen = createBrowserScreen({ start: () => new Promise<BrowserDisplayStart>((resolve) => { finish = resolve; }) });
    const starting = screen.ensure();
    const stopping = screen.stop();
    finish?.({ ok: true, display });
    await starting;
    await stopping;
    expect(display.stopped).toBe(1);
    expect(screen.display()).toBeUndefined();
  });
});
