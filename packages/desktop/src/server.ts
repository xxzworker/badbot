import { execFile, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { parseLocalLoginUrl } from "./config.js";

export interface LocalServerOptions {
  userDataDir: string;
  serverEntry: string;
  webDir: string;
  cwd: string;
  executable: string;
  environment?: NodeJS.ProcessEnv;
  /** Tried first, so the page keeps its origin (and its localStorage: drafts, theme) across launches. */
  preferredPort?: number;
  readyTimeoutMs?: number;
}

export interface LocalServerResult {
  baseUrl: string;
  loginUrl?: string;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const FALLBACK_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];
const PATH_MARK = "__PIBOT_PATH__";
const LOGIN_LINE_PREFIX = "PIBOT_LOCAL_LOGIN_URL=";

/** The login line carries a one-time token; it is a credential, not a log line. */
function isLoginLine(line: string): boolean {
  return line.startsWith(LOGIN_LINE_PREFIX);
}

/** Drop the login lines from captured output, so neither the crash page nor the log file keeps the token. */
export function stripLoginLines(text: string): string {
  return text.split(/\r?\n/).filter((line) => !isLoginLine(line)).join("\n");
}

function pathWithFallback(pathValue: string | undefined): string {
  const parts = (pathValue ?? "").split(":").filter((part) => part !== "");
  for (const part of FALLBACK_PATH) if (!parts.includes(part)) parts.push(part);
  return parts.join(":");
}

async function resolveChildEnvironment(environment: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (process.platform === "win32") return environment;
  const shell = environment.SHELL ?? process.env.SHELL ?? "/bin/sh";
  const path = await new Promise<string | undefined>((resolve) => {
    // Interactive shells may print banners (oh-my-zsh, nvm, conda); only the marked value counts.
    execFile(shell, ["-ilc", `printf '${PATH_MARK}%s${PATH_MARK}' "$PATH"`], { env: environment, timeout: 3000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      const marked = error === null ? new RegExp(`${PATH_MARK}(.*?)${PATH_MARK}`, "s").exec(stdout)?.[1]?.trim() : undefined;
      resolve(marked === undefined || marked === "" ? undefined : marked);
    });
  });
  return { ...environment, PATH: pathWithFallback(path ?? environment.PATH) };
}

export async function pickFreePort(host = "127.0.0.1", preferred?: number): Promise<number> {
  const listen = async (port: number): Promise<number> => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port }, () => resolve());
    });
    const address = server.address();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (address === null || typeof address === "string") throw new Error("无法取得可用端口");
    return address.port;
  };
  if (preferred !== undefined) {
    try {
      return await listen(preferred);
    } catch {
      // Taken by something else: use any free port.
    }
  }
  return listen(0);
}

export class LocalServer {
  private child: ChildProcess | null = null;
  private output = "";
  private logPath: string | null = null;
  /** The tail of the last log write; it has no newline yet, so it is held back until it is a complete line. */
  private logPending = "";
  private exitPromise: Promise<void> | null = null;

  public get lastLogLines(): string {
    return this.output.split(/\r?\n/).filter((line) => line !== "" && !isLoginLine(line)).slice(-30).join("\n");
  }

  public get process(): ChildProcess | null {
    return this.child;
  }

  public async start(options: LocalServerOptions): Promise<LocalServerResult> {
    if (this.child !== null) throw new Error("本地服务器已经启动");
    const port = await pickFreePort("127.0.0.1", options.preferredPort);
    const dataDir = join(options.userDataDir, "data");
    const logDir = join(options.userDataDir, "logs");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    this.logPath = join(logDir, "server.log");
    this.logPending = "";
    const baseEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.environment ?? {}),
      ELECTRON_RUN_AS_NODE: "1",
      PIBOT_DATA_DIR: dataDir,
      PIBOT_HOST: "127.0.0.1",
      PIBOT_PORT: String(port),
      PIBOT_LOCAL_LOGIN: "1",
      PIBOT_WEB_DIR: options.webDir,
      PIBOT_PARENT_STDIN: "1",
    };
    const env = await resolveChildEnvironment(baseEnvironment);
    const child = spawn(options.executable, [options.serverEntry], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.output = "";
    this.exitPromise = new Promise<void>((resolve) => {
      // A failed spawn emits error + close, but never exit.
      child.once("close", () => {
        if (this.child === child) this.child = null;
        this.flushLog();
        resolve();
      });
    });
    const capture = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      this.output = `${this.output}${text}`.slice(-20000);
      this.writeLog(text);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    child.once("error", (error) => capture(Buffer.from(`${error.message}\n`)));
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      await this.waitUntilReady(baseUrl, options.readyTimeoutMs ?? 30000);
    } catch (error: unknown) {
      await this.stop();
      throw error;
    }
    const loginUrl = parseLocalLoginUrl(this.output);
    return loginUrl === undefined ? { baseUrl } : { baseUrl, loginUrl };
  }

  /** Complete lines only: a chunk may end mid-line, and that line could still turn out to be the login line. */
  private writeLog(text: string): void {
    const lines = `${this.logPending}${text}`.split(/\r?\n/);
    this.logPending = lines.pop() ?? "";
    this.appendLog(lines);
  }

  private appendLog(lines: readonly string[]): void {
    const logPath = this.logPath;
    const kept = lines.filter((line) => !isLoginLine(line));
    if (logPath === null || kept.length === 0) return;
    const payload = `${kept.join("\n")}\n`;
    const bytes = Buffer.byteLength(payload, "utf8");
    if (existsSync(logPath) && statSync(logPath).size + bytes > MAX_LOG_BYTES) {
      const previous = `${logPath}.1`;
      rmSync(previous, { force: true });
      renameSync(logPath, previous);
    }
    appendFileSync(logPath, payload, "utf8");
  }

  private flushLog(): void {
    const rest = this.logPending;
    this.logPending = "";
    if (rest !== "") this.appendLog([rest]);
  }

  public async stop(): Promise<void> {
    const child = this.child;
    const exitPromise = this.exitPromise;
    if (child === null || exitPromise === null) return;
    child.stdin?.end();
    await Promise.race([exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
    if (this.child === child) {
      child.kill("SIGTERM");
      await Promise.race([exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
    }
    if (this.child === child) {
      child.kill("SIGKILL");
      await Promise.race([exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
      this.child = null;
    }
    this.flushLog();
    this.exitPromise = null;
  }

  private async waitUntilReady(baseUrl: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      if (this.child === null) throw new Error(`本地服务器意外退出\n${this.lastLogLines}`);
      try {
        const response = await fetch(`${baseUrl}/api/v1/auth/state`, { signal: AbortSignal.timeout(1000) });
        if (response.ok) return;
        lastError = `HTTP ${response.status}`;
      } catch (error: unknown) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`本地服务器启动超时（${lastError}）\n${this.lastLogLines}`);
  }
}
