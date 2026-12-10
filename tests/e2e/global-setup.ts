import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import net from "node:net";

interface RunningServer {
  child: ChildProcess;
  output: () => string;
}

function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolvePromise, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = probe.address();
  if (address === null || typeof address === "string") {
    probe.close();
    throw new Error("Unable to allocate an ephemeral E2E port");
  }
  const port = address.port;
  await new Promise<void>((resolvePromise, reject) => {
    probe.close((error) => (error === undefined ? resolvePromise() : reject(error)));
  });
  return port;
}

function startServer(root: string, port: number, dataDir: string): RunningServer {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIBOT_DATA_DIR: dataDir,
    PIBOT_FAKE_MODEL: "1",
    DEEPSEEK_API_KEY: "",
    PIBOT_HOST: "127.0.0.1",
    PIBOT_PORT: String(port),
    PIBOT_WEB_DIR: join(root, "packages/web/dist"),
  };
  const child = spawn(process.execPath, [join(root, "packages/server/dist/main.js")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  return { child, output: () => output };
}

async function waitForHealth(baseUrl: string, server: RunningServer): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError = "server did not answer";
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(`E2E server exited before health check:\n${server.output()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/healthz`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`Timed out waiting for E2E server health (${lastError}):\n${server.output()}`);
}

async function stopServer(server: RunningServer): Promise<void> {
  if (server.child.exitCode !== null) return;
  server.child.kill("SIGTERM");
  await new Promise<void>((resolvePromise) => {
    const timeout = setTimeout(() => {
      server.child.kill("SIGKILL");
      resolvePromise();
    }, 5_000);
    server.child.once("exit", () => {
      clearTimeout(timeout);
      resolvePromise();
    });
  });
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const root = repositoryRoot();
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-e2e-data-"));
  const server = startServer(root, port, dataDir);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl, server);
  } catch (error) {
    await stopServer(server);
    rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
  process.env["PIBOT_E2E_BASE_URL"] = baseUrl;
  process.env["PIBOT_E2E_DATA_DIR"] = dataDir;
  return async () => {
    await stopServer(server);
    rmSync(dataDir, { recursive: true, force: true });
  };
}
