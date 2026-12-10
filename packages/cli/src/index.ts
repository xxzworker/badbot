#!/usr/bin/env node

import { homedir } from "node:os";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
import { extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface CliOptions {
  demo: boolean;
  noOpen: boolean;
  website: boolean;
  port?: number;
  help: boolean;
}

function printHelp(): void {
  console.log(`用法：badbot [选项]

选项：
  website         启动 BadBot 官网（默认端口 8000）
  --demo          使用离线演示模型，无需 API 密钥
  --no-open       不自动打开浏览器
  --port <端口>  指定端口（默认 8787，占用时自动顺延）
  --help          显示帮助`);
}

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("端口必须是 1 到 65535 之间的整数");
  }
  return port;
}

function parseArgs(args: readonly string[]): CliOptions {
  let demo = false;
  let noOpen = false;
  let website = false;
  let help = false;
  let port: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "website" || arg === "site" || arg === "--website") website = true;
    else if (arg === "--demo") demo = true;
    else if (arg === "--no-open") noOpen = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--port") {
      const raw = args[index + 1];
      if (raw === undefined) throw new Error("--port 后面需要端口号");
      port = parsePort(raw);
      index += 1;
    } else {
      throw new Error(`未知选项：${arg}`);
    }
  }
  return { demo, noOpen, website, ...(port === undefined ? {} : { port }), help };
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    const finish = (available: boolean): void => {
      probe.removeAllListeners();
      probe.close(() => resolve(available));
    };
    probe.once("error", () => finish(false));
    probe.listen({ port, host: "127.0.0.1" }, () => finish(true));
  });
}

async function findPort(preferred: number): Promise<number> {
  for (let port = preferred; port <= 65535; port += 1) {
    if (await canListen(port)) return port;
  }
  throw new Error("没有可用端口");
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.once("error", () => {
    console.error(`无法自动打开浏览器，请手动打开：${url}`);
  });
  child.unref();
}

function nodeIsRecentEnough(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split(".").map((part) => Number(part));
  // pi and undici 8 need 22.19; node:sqlite alone would have been happy with less.
  return major > 22 || (major === 22 && minor >= 19);
}

const WEBSITE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function websiteFilePath(root: string, requestUrl: string): string | undefined {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, "http://127.0.0.1").pathname);
  } catch {
    return undefined;
  }
  const requested = pathname === "/" ? "index.html" : normalize(pathname).replace(/^[/\\]+/u, "");
  const file = resolve(root, requested);
  const fromRoot = relative(root, file);
  if (fromRoot === "" || fromRoot.startsWith("..") || isAbsolute(fromRoot)) return undefined;
  return file;
}

function serveWebsite(root: string, request: IncomingMessage, response: ServerResponse): void {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" });
    response.end("Method Not Allowed");
    return;
  }
  const requested = websiteFilePath(root, request.url ?? "/");
  const fallback = join(root, "index.html");
  const file = requested !== undefined && existsSync(requested) && statSync(requested).isFile() ? requested : fallback;
  if (!existsSync(file)) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Website build not found");
    return;
  }
  response.writeHead(200, {
    "cache-control": file === fallback ? "no-cache" : "public, max-age=31536000, immutable",
    "content-type": WEBSITE_CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(file).on("error", () => {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }).pipe(response);
}

async function runWebsite(packageDir: string, preferredPort: number, noOpen: boolean): Promise<void> {
  const siteDir = join(packageDir, "../site");
  if (!existsSync(join(siteDir, "index.html"))) {
    throw new Error("官网构建文件不存在，请重新安装 badbot，或从源码运行 pnpm --filter @pibot/website build");
  }
  const port = await findPort(preferredPort);
  const server = createHttpServer((request, response) => serveWebsite(siteDir, request, response));
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolvePromise);
  });
  const url = `http://127.0.0.1:${port}/`;
  console.log(`BadBot 官网已启动：${url}`);
  if (!noOpen) openBrowser(url);
  const shutdown = (): void => {
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  if (!nodeIsRecentEnough()) {
    console.error("BadBot 需要 Node.js 22.19 或更新版本。请升级 Node.js 后重试。");
    process.exitCode = 1;
    return;
  }
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("运行 badbot --help 查看用法。");
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  const packageDir = fileURLToPath(new URL(".", import.meta.url));
  if (options.website) {
    await runWebsite(packageDir, options.port ?? 8000, options.noOpen);
    return;
  }
  const dataDir = resolve(process.env["PIBOT_DATA_DIR"] ?? join(homedir(), ".pibot"));
  const startup = await import("@pibot/server/runtime/startup.js");
  const existingLock = startup.readInstanceLock(dataDir);
  if (existingLock !== undefined && !startup.isInstanceLockStale(existingLock)) {
    const url = existingLock.url === "" ? "（地址未知）" : existingLock.url;
    console.log(`BadBot 已在运行：${url}（数据目录：${dataDir}）`);
    if (!options.noOpen && existingLock.url !== "") openBrowser(existingLock.url);
    return;
  }
  const preferredPort = options.port ?? 8787;
  const port = await findPort(preferredPort);
  process.env["PIBOT_DATA_DIR"] = dataDir;
  process.env["PIBOT_HOST"] = "127.0.0.1";
  process.env["PIBOT_PORT"] = String(port);
  process.env["PIBOT_LOCAL_LOGIN"] = "1";
  const packagedWebDir = join(packageDir, "../web/dist");
  process.env["PIBOT_WEB_DIR"] = existsSync(packagedWebDir) ? packagedWebDir : join(packageDir, "../../web/dist");
  if (options.demo) process.env["PIBOT_FAKE_MODEL"] = "1";
  process.env["PIBOT_VERSION"] ??= cliVersion(packageDir);
  // node:sqlite still announces itself as experimental; that line means nothing to someone trying BadBot.
  process.removeAllListeners("warning");
  process.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && warning.message.includes("SQLite")) return;
    console.warn(warning);
  });
  let loginUrl: string | undefined;
  let started: Awaited<ReturnType<typeof startup.startServer>>;
  try {
    started = await startup.startServer({
      handleSignals: false,
      onReady: (url) => {
        loginUrl = url;
      },
    });
  } catch (error) {
    if (error instanceof startup.InstanceLockError) {
      console.log(`BadBot 已在运行：${error.lock.url === "" ? "（地址未知）" : error.lock.url}（数据目录：${dataDir}）`);
      if (!options.noOpen && error.lock.url !== "") openBrowser(error.lock.url);
      return;
    }
    throw error;
  }
  console.log(`BadBot 已启动：${started.url}（数据目录：${dataDir}）`);
  if (loginUrl !== undefined) {
    if (options.noOpen) console.log(`在浏览器打开这个地址登录（10 分钟内有效，只能用一次）：${loginUrl}`);
    else openBrowser(loginUrl);
  }
  console.log("停止运行请按 Ctrl+C。");
  const shutdown = (): void => {
    void started.close().then(() => process.exit(0)).catch(() => process.exit(1));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function cliVersion(packageDir: string): string {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(packageDir, "../package.json"), "utf8"));
    if (typeof manifest === "object" && manifest !== null && "version" in manifest && typeof manifest.version === "string") {
      return manifest.version;
    }
  } catch {
    // The settings page then shows no version.
  }
  return "";
}

await main();
