import { DatabaseSync } from "node:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bootstrapAuth, ChaosWs, sleep, waitFor } from "./harness.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SERVER_ENTRY = join(REPO_ROOT, "packages", "server", "dist", "main.js");

interface RunningServer {
  child: ChildProcess;
  port: number;
  output(): string;
}

const children: ChildProcess[] = [];
const dataDirs: string[] = [];

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolvePromise, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  const port = address.port;
  await new Promise<void>((resolvePromise, reject) => probe.close((error) => (error === undefined ? resolvePromise() : reject(error))));
  return port;
}

async function start(dataDir: string, parentStdin = false): Promise<RunningServer> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIBOT_DATA_DIR: dataDir,
    PIBOT_FAKE_MODEL: "1",
    PIBOT_HOST: "127.0.0.1",
    PIBOT_PORT: String(port),
    PIBOT_WEB_DIR: join(dataDir, "no-web"),
    ...(parentStdin ? { PIBOT_PARENT_STDIN: "1" } : {}),
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], { cwd: REPO_ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  const append = (chunk: Buffer): void => {
    output += chunk.toString();
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  await waitFor(
    "server health",
    async () => {
      if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
      try {
        const response = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
        return response.ok ? true : undefined;
      } catch {
        return undefined;
      }
    },
    30_000,
  );
  return { child, port, output: () => output };
}

async function waitExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return await new Promise((resolvePromise) => child.once("exit", (code) => resolvePromise(code)));
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const directory of dataDirs.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("chaos: instance lock", () => {
  it("rejects a second server in the same data directory", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "pibot-chaos-lock-"));
    dataDirs.push(dataDir);
    const first = await start(dataDir);
    const second = await startSecond(dataDir);
    expect(second.code).not.toBe(0);
    expect(second.output).toContain("数据目录");
    expect(second.output).toContain("已被占用");
    first.child.kill("SIGTERM");
    await waitExit(first.child);
  });

  it("allows an immediate restart after a hard crash", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "pibot-chaos-lock-crash-"));
    dataDirs.push(dataDir);
    const first = await start(dataDir);
    first.child.kill("SIGKILL");
    await waitExit(first.child);
    const second = await start(dataDir);
    expect(second.child.exitCode).toBeNull();
    second.child.kill("SIGTERM");
    await waitExit(second.child);
  });

  it("shuts down cleanly when the parent closes stdin", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "pibot-chaos-lock-stdin-"));
    dataDirs.push(dataDir);
    const server = await start(dataDir, true);
    const { token } = await bootstrapAuth(`http://127.0.0.1:${String(server.port)}`);
    const ws = await ChaosWs.connect(`http://127.0.0.1:${String(server.port)}`, token);
    expect((await ws.request({ type: "chat.send", botId: "main", text: "写入收件箱" })).type).toBe("ack");
    await waitFor("chat turn", () => (ws.received.some((event) => event.type === "turn.state" && event.state === "idle") ? true : undefined));
    ws.close();
    server.child.stdin?.end();
    expect(await waitExit(server.child)).toBe(0);
    expect(existsSync(join(dataDir, "pibot.db"))).toBe(true);
    const db = new DatabaseSync(join(dataDir, "pibot.db"));
    try {
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()).toBeDefined();
      expect(db.prepare("SELECT COUNT(*) AS count FROM inbox").get()).toEqual({ count: 1 });
    } finally {
      db.close();
    }
  }, 45_000);
});

async function startSecond(dataDir: string): Promise<{ code: number | null; output: string }> {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: { ...process.env, PIBOT_DATA_DIR: dataDir, PIBOT_FAKE_MODEL: "1", PIBOT_HOST: "127.0.0.1", PIBOT_PORT: String(port), PIBOT_WEB_DIR: join(dataDir, "no-web") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await waitExit(child);
  await sleep(20);
  return { code, output };
}
