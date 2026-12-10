import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * A screen for the browser helper's Chromium, so the owner can watch it and take it over: Xvfb draws
 * the browser, x11vnc serves the screen. Nothing listens on TCP: X and VNC are reached through files
 * in a directory only pibot's user can open, and the X server takes only clients holding the cookie
 * written there. The owner reaches the VNC sockets through pibot's own login (routes-browser.ts).
 *
 * Two VNC servers share the screen: "view" ignores input, so the owner can watch while the helper
 * works; "control" takes mouse and keyboard and is only bridged while a hand-over is open.
 */
export interface BrowserDisplay {
  /** For the browser's process: DISPLAY and XAUTHORITY. */
  readonly env: Record<string, string>;
  readonly size: { width: number; height: number };
  socket(mode: "view" | "control"): string;
  /** False once Xvfb or a VNC server has exited. */
  alive(): boolean;
  stop(): Promise<void>;
}

export type BrowserDisplayStart = { ok: true; display: BrowserDisplay } | { ok: false; reason: string };

export const BROWSER_DISPLAY_SIZE = { width: 1280, height: 800 } as const;
const START_TIMEOUT_MS = 10_000;

/** An executable on PATH, or undefined. */
export function findExecutable(name: string, path = process.env["PATH"] ?? ""): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/**
 * An Xauthority file with one MIT-MAGIC-COOKIE-1 entry for any address and display (FamilyWild,
 * empty address and number), in the format libXau reads: big-endian lengths before each field.
 */
export function xauthorityEntry(cookie: Buffer): Buffer {
  const field = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(0xffff);
  return Buffer.concat([family, field(Buffer.alloc(0)), field(Buffer.alloc(0)), field(Buffer.from("MIT-MAGIC-COOKIE-1")), field(cookie)]);
}

function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = (): void => {
      if (check()) resolve(true);
      else if (Date.now() - started > timeoutMs) resolve(false);
      else setTimeout(tick, 50);
    };
    tick();
  });
}

/** Xvfb picks a free display number and writes it to fd 3. */
function readDisplayNumber(xvfb: ChildProcess): Promise<string | undefined> {
  const pipe = xvfb.stdio[3];
  if (pipe === null || pipe === undefined || !("on" in pipe)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let text = "";
    const timer = setTimeout(() => resolve(undefined), START_TIMEOUT_MS);
    pipe.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const match = /^(\d+)\n/.exec(text);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    xvfb.once("exit", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

export async function startBrowserDisplay(options: {
  dir: string;
  log?: (message: string) => void;
  platform?: NodeJS.Platform;
}): Promise<BrowserDisplayStart> {
  if ((options.platform ?? process.platform) !== "linux") {
    return { ok: false, reason: "浏览器画面只在 Linux 服务器上可用" };
  }
  const xvfbPath = findExecutable("Xvfb");
  const x11vncPath = findExecutable("x11vnc");
  if (xvfbPath === undefined || x11vncPath === undefined) {
    return { ok: false, reason: "服务器没有装 Xvfb 和 x11vnc（Debian/Ubuntu：apt install xvfb x11vnc）" };
  }
  rmSync(options.dir, { recursive: true, force: true });
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const authFile = join(options.dir, "Xauthority");
  writeFileSync(authFile, xauthorityEntry(randomBytes(16)), { mode: 0o600 });

  const children: ChildProcess[] = [];
  let dead = false;
  const stop = async (): Promise<void> => {
    dead = true;
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("exit", () => resolve());
            child.kill("SIGTERM");
            setTimeout(() => {
              child.kill("SIGKILL");
              resolve();
            }, 2_000).unref();
          }),
      ),
    );
    rmSync(options.dir, { recursive: true, force: true });
  };
  const watch = (child: ChildProcess, name: string): void => {
    children.push(child);
    child.once("exit", (code, signal) => {
      if (!dead) options.log?.(`${name} exited (${String(code ?? signal)}); the browser screen is gone`);
      dead = true;
    });
    child.once("error", (error) => {
      options.log?.(`${name} failed: ${error.message}`);
      dead = true;
    });
  };

  const { width, height } = BROWSER_DISPLAY_SIZE;
  const xvfb = spawn(
    xvfbPath,
    ["-displayfd", "3", "-screen", "0", `${String(width)}x${String(height)}x24`, "-nolisten", "tcp", "-auth", authFile],
    { stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  watch(xvfb, "Xvfb");
  const number = await readDisplayNumber(xvfb);
  if (number === undefined) {
    await stop();
    return { ok: false, reason: "Xvfb 没能启动" };
  }
  const display = `:${number}`;
  const sockets = { view: join(options.dir, "view.sock"), control: join(options.dir, "control.sock") };
  for (const mode of ["view", "control"] as const) {
    const vnc = spawn(
      x11vncPath,
      [
        "-display", display,
        "-auth", authFile,
        "-unixsock", sockets[mode],
        // No TCP at all: -rfbport 0 alone still listens on [::]:5900 without a password, and
        // -noipv6 does not stop it; -rfbportv6 -1 does. (-localhost would also turn away the unix
        // socket's clients right after the greeting.)
        "-rfbport", "0",
        "-rfbportv6", "-1",
        "-forever",
        "-shared",
        "-nopw",
        "-quiet",
        ...(mode === "view" ? ["-viewonly"] : []),
      ],
      { stdio: "ignore" },
    );
    watch(vnc, `x11vnc (${mode})`);
  }
  const ready = await waitFor(() => dead || (existsSync(sockets.view) && existsSync(sockets.control)), START_TIMEOUT_MS);
  if (!ready || dead) {
    await stop();
    return { ok: false, reason: "x11vnc 没能启动" };
  }
  return {
    ok: true,
    display: {
      env: { DISPLAY: display, XAUTHORITY: authFile },
      size: { width, height },
      socket: (mode) => sockets[mode],
      alive: () => !dead,
      stop,
    },
  };
}

/** True for a Playwright MCP launch the screen can show. */
export function isPlaywrightLaunch(args: readonly string[]): boolean {
  return args.some((arg) => arg === "@playwright/mcp" || arg.startsWith("@playwright/mcp@"));
}

/** What Playwright keeps of its screenshots: a helper takes one per step, and only the newest matter. */
const BROWSER_OUTPUT_MAX_BYTES = 50 * 1024 * 1024;

/**
 * The server's one browser screen, started the first time the browser launches and again after it
 * died. PIBOT_BROWSER_SCREEN=0 keeps the browser headless.
 */
export function createBrowserScreen(options: {
  log?: (message: string) => void;
  start?: () => Promise<BrowserDisplayStart>;
  enabled?: boolean;
  /** Where Playwright writes the files it names itself (screenshots), instead of the bots' workspace. */
  outputDir?: string;
}) {
  const start =
    options.start ??
    (() =>
      startBrowserDisplay({
        dir: mkdtempSync(join(tmpdir(), "pibot-screen-")),
        ...(options.log !== undefined ? { log: options.log } : {}),
      }));
  let current: Promise<BrowserDisplayStart> | undefined;
  let settled: BrowserDisplayStart | undefined;
  const ensure = async (): Promise<BrowserDisplayStart> => {
    if (options.enabled === false) return { ok: false, reason: "PIBOT_BROWSER_SCREEN=0：浏览器画面已关闭" };
    if (current === undefined || (settled?.ok === true && !settled.display.alive())) {
      const previous = settled?.ok === true ? settled.display : undefined;
      settled = undefined;
      current = (previous === undefined ? start() : previous.stop().then(start)).then((result) => {
        settled = result;
        if (!result.ok) options.log?.(`browser screen unavailable: ${result.reason}`);
        return result;
      });
    }
    return current;
  };
  return {
    ensure,
    /** The live screen, if the browser has started on one. */
    display: (): BrowserDisplay | undefined => (settled?.ok === true && settled.display.alive() ? settled.display : undefined),
    /** Why there is no screen, once a start was tried. */
    unavailable: (): string | undefined => (settled?.ok === false ? settled.reason : undefined),
    /** Headed on the screen when there is one; the stored args otherwise. */
    launchFor: async (config: { args: string[] }): Promise<{ args: string[]; env: Record<string, string> } | undefined> => {
      if (!isPlaywrightLaunch(config.args)) return undefined;
      const output: Record<string, string> =
        options.outputDir === undefined
          ? {}
          : { PLAYWRIGHT_MCP_OUTPUT_DIR: options.outputDir, PLAYWRIGHT_MCP_OUTPUT_MAX_SIZE: String(BROWSER_OUTPUT_MAX_BYTES) };
      const result = await ensure();
      if (result.ok) return { args: config.args.filter((arg) => arg !== "--headless"), env: { ...output, ...result.display.env } };
      return options.outputDir === undefined ? undefined : { args: config.args, env: output };
    },
    stop: async (): Promise<void> => {
      const result = await current;
      if (result?.ok === true) await result.display.stop();
    },
  };
}

export type BrowserScreen = ReturnType<typeof createBrowserScreen>;
