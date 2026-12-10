import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostRecord } from "../store/hosts-repo.js";
import { stopScriptCommand, stoppableScript } from "./desktop.js";
import { SshManager } from "./ssh.js";

const sleep = promisify(setTimeout);
const describeIntegration = existsSync("/usr/sbin/sshd") ? describe : describe.skip;

describeIntegration("a stopped desktop step on a real sshd", () => {
  const root = mkdtempSync(join(tmpdir(), "pibot-stop-"));
  let sshd: ChildProcess | undefined;
  let manager: SshManager;
  let host: HostRecord;
  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((r) => server.close(() => r()));
    manager = new SshManager({ dataDir: join(root, "data"), getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    writeFileSync(join(root, "ak"), `${await manager.publicKey()}\n`, { mode: 0o600 });
    await new Promise<void>((r, j) => { const c = spawn("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, "hk")]); c.once("close", (code) => code === 0 ? r() : j(new Error("keygen"))); });
    const user = process.env["USER"] ?? "dev";
    writeFileSync(join(root, "cfg"), `Port ${String(port)}\nListenAddress 127.0.0.1\nHostKey ${join(root, "hk")}\nAuthorizedKeysFile ${join(root, "ak")}\nPidFile ${join(root, "pid")}\nUsePAM no\nStrictModes no\nPasswordAuthentication no\nAllowUsers ${user}\nLogLevel QUIET\n`, { mode: 0o600 });
    sshd = spawn("/usr/sbin/sshd", ["-D", "-f", join(root, "cfg")], { stdio: "ignore" });
    for (let i = 0; i < 100; i += 1) {
      const ok = await new Promise<boolean>((r) => { const s = createConnection({ host: "127.0.0.1", port }); s.once("connect", () => { s.destroy(); r(true); }); s.once("error", () => { s.destroy(); r(false); }); });
      if (ok) break;
      await sleep(50);
    }
    host = { id: "real", name: "real", host: "127.0.0.1", port, user, dir: "~", hasOwnKey: false, status: "unknown" };
  }, 15_000);
  afterAll(async () => { await manager.close(); sshd?.kill("SIGTERM"); await sleep(200); rmSync(root, { recursive: true, force: true }); });

  /** Polls until `check` holds; false once `ms` pass. The wait bounds a failure, it never decides a pass. */
  const waitFor = async (check: () => boolean, ms = 10_000): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) return false;
      await sleep(50);
    }
    return true;
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Starts a script that records its pid and then waits for a release file before it acts. The stop
   * goes out only once the pid file shows the script is running on the far side, so a slow ssh
   * connect cannot turn "stopped before it started" into a pass. After the stop: a script that
   * survived is released and must act; a killed one must be gone before the release, so it cannot.
   */
  const actedAfterStop = async (wrap: (script: string) => string, stop?: () => Promise<unknown>): Promise<boolean> => {
    const base = join(root, `${String(Date.now())}-${String(Math.random()).slice(2)}`);
    const [pidFile, release, marker] = [`${base}.pid`, `${base}.release`, `${base}.marker`];
    const controller = new AbortController();
    const script = `echo $$ > '${pidFile}'; while [ ! -e '${release}' ]; do sleep 0.05; done; touch '${marker}'`;
    const run = manager.exec("real", wrap(script), { timeout: 30, signal: controller.signal }).catch(() => undefined);
    expect(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    controller.abort();
    await run;
    await stop?.();
    if (stop !== undefined) expect(await waitFor(() => !alive(pid))).toBe(true);
    writeFileSync(release, "");
    if (stop !== undefined) return existsSync(marker);
    return waitFor(() => existsSync(marker));
  };

  it("a stopped ssh command keeps running on the far side unless it is killed", async () => {
    expect(await actedAfterStop((script) => script)).toBe(true);
    const mark = "pibot-desktop-test1";
    expect(await actedAfterStop((script) => stoppableScript(script, mark), () => manager.exec("real", stopScriptCommand(mark), { timeout: 10 }))).toBe(false);
  }, 60_000);
});
