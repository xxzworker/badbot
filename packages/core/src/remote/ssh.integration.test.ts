import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostRecord } from "../store/hosts-repo.js";
import { createShellToolDefinitions } from "../exec/shell-tools.js";
import { fileDigest, SshManager } from "./ssh.js";
import { createSshTool, SSH_READ_HEAD_BYTES } from "./tool.js";

const sshdAvailable = existsSync("/usr/sbin/sshd");
const describeIntegration = sshdAvailable ? describe : describe.skip;
const sleep = promisify(setTimeout);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveResult, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveResult());
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolveResult) => server.close(() => resolveResult()));
  return address.port;
}

async function waitForSsh(port: number, processHandle: ChildProcess, log: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (processHandle.exitCode !== null) throw new Error(`sshd exited: ${log()}`);
    try {
      await new Promise<void>((resolveResult, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.once("connect", () => { socket.destroy(); resolveResult(); });
        socket.once("error", (error) => { socket.destroy(); reject(error); });
      });
      return;
    } catch {
      await sleep(50);
    }
  }
  throw new Error(`sshd did not listen: ${log()}`);
}

/** A TCP relay in front of sshd that can cut every connection once enough bytes went one way. */
async function startCuttingProxy(target: number): Promise<{ port: number; cutAfter(bytes: number, direction: "up" | "down"): void; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  let limit: { bytes: number; direction: "up" | "down"; seen: number } | undefined;
  const count = (direction: "up" | "down", data: Buffer): void => {
    if (limit === undefined || limit.direction !== direction) return;
    limit.seen += data.length;
    if (limit.seen < limit.bytes) return;
    limit = undefined;
    for (const socket of sockets) socket.destroy();
  };
  const server: Server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: target });
    sockets.add(client);
    sockets.add(upstream);
    client.on("data", (data: Buffer) => { count("up", data); if (!upstream.destroyed) upstream.write(data); });
    upstream.on("data", (data: Buffer) => { count("down", data); if (!client.destroyed) client.write(data); });
    const close = (): void => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on("close", close).on("error", close);
    upstream.on("close", close).on("error", close);
  });
  await new Promise<void>((resolveResult) => server.listen(0, "127.0.0.1", () => resolveResult()));
  return {
    port: (server.address() as AddressInfo).port,
    cutAfter: (bytes, direction) => { limit = { bytes, direction, seen: 0 }; },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveResult) => server.close(() => resolveResult()));
    },
  };
}

describeIntegration(`real sshd integration (${sshdAvailable ? "enabled" : "skipped: /usr/sbin/sshd absent"})`, () => {
  const root = mkdtempSync(join(tmpdir(), "pibot-real-sshd-"));
  const dataDir = join(root, "data");
  const remoteDir = join(root, "remote dir");
  const hostKey = join(root, "host_key");
  const config = join(root, "sshd_config");
  const logFile = join(root, "sshd.log");
  let port = 0;
  let sshd: ChildProcess | undefined;
  let manager: SshManager;
  let host: HostRecord;
  let log = "";

  const startSshd = async (): Promise<void> => {
    sshd = spawn("/usr/sbin/sshd", ["-D", "-f", config, "-E", logFile], { stdio: ["ignore", "ignore", "pipe"] });
    sshd.stderr?.on("data", (chunk: Buffer) => { log += chunk.toString("utf8"); });
    await waitForSsh(port, sshd, () => `${log}${readFileSync(logFile, "utf8")}`);
  };
  const stopSshd = async (): Promise<void> => {
    const processHandle = sshd;
    if (processHandle === undefined || processHandle.exitCode !== null) return;
    processHandle.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolveResult) => processHandle.once("close", () => resolveResult())),
      sleep(2_000),
    ]);
    if (processHandle.exitCode === null) processHandle.kill("SIGKILL");
    sshd = undefined;
  };

  beforeAll(async () => {
    mkdirSync(remoteDir, { recursive: true });
    port = await freePort();
    manager = new SshManager({
      dataDir,
      getHost: () => host,
      listHosts: () => [host],
      updateHost: (_id, patch) => {
        const next: HostRecord = { ...host };
        if (patch.status !== undefined) next.status = patch.status;
        if (patch.dir !== undefined) next.dir = patch.dir;
        if (patch.error === null) delete next.error;
        else if (patch.error !== undefined) next.error = patch.error;
        if (patch.fingerprint === null) delete next.fingerprint;
        else if (patch.fingerprint !== undefined) next.fingerprint = patch.fingerprint;
        if (patch.lastCheckedAt === null) delete next.lastCheckedAt;
        else if (patch.lastCheckedAt !== undefined) next.lastCheckedAt = patch.lastCheckedAt;
        if (patch.profile === null) delete next.profile;
        else if (patch.profile !== undefined) next.profile = patch.profile;
        if (patch.loginPath === null) delete next.loginPath;
        else if (patch.loginPath !== undefined) next.loginPath = patch.loginPath;
        host = next;
      },
    });
    const publicKey = await manager.publicKey();
    const authorized = join(root, "authorized_keys");
    writeFileSync(authorized, `${publicKey}\n`, { mode: 0o600 });
    const currentUser = process.env["USER"] ?? "dev";
    const hostKeyResult = await new Promise<void>((resolveResult, reject) => {
      const child = spawn("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolveResult() : reject(new Error(`ssh-keygen exited ${String(code)}`)));
    });
    void hostKeyResult;
    writeFileSync(config, `Port ${String(port)}\nListenAddress 127.0.0.1\nHostKey ${hostKey}\nAuthorizedKeysFile ${authorized}\nPidFile ${join(root, "sshd.pid")}\nUsePAM no\nStrictModes no\nPasswordAuthentication no\nPubkeyAuthentication yes\nPermitRootLogin no\nAllowUsers ${currentUser}\nLogLevel QUIET\n`, { mode: 0o600 });
    host = { id: "real", name: "real", host: "127.0.0.1", port, user: currentUser, dir: "~", hasOwnKey: false, status: "unknown" };
    await startSshd();
  }, 15_000);

  afterAll(async () => {
    await manager.close();
    await stopSshd();
    rmSync(root, { recursive: true, force: true });
  });

  it("tests home directories, uses pi operations, preserves output, and kills remote processes", async () => {
    const tested = await manager.test("real");
    expect(tested.ok).toBe(true);
    expect(tested.host.dir.startsWith("/")).toBe(true);
    expect(tested.host.fingerprint).toMatch(/^SHA256:/);
    const subdir = posix.join(tested.host.dir, "sub dir");
    await manager.exec("real", `mkdir -p -- '${subdir.replaceAll("'", "'\\''")}'`);
    host = { ...host, dir: "~/sub dir" };
    const subdirTest = await manager.test("real");
    expect(subdirTest.ok).toBe(true);
    expect(subdirTest.host.dir).toBe(subdir);
    const operations = manager.writeOperations("real", subdir);
    const file = posix.join(subdir, "quote' $ ` 中文.txt");
    await operations.writeFile(file, "hello");
    expect((await manager.readOperations("real", subdir).readFile(file)).toString()).toBe("hello");
    await manager.readOperations("real", subdir).access(file);
    await manager.editOperations("real", subdir).access(file);
    await manager.editOperations("real", subdir).writeFile(file, "edited");
    expect((await manager.readOperations("real", subdir).readFile(file)).toString()).toBe("edited");
    const big = "x".repeat(2 * 1024 * 1024 + 10);
    await manager.writeOperations("real", subdir).writeFile(file, big);
    expect((await manager.readOperations("real", subdir).readFile(file)).toString()).toBe(big);
    const output: Buffer[] = [];
    const bash = manager.bashOperations("real", subdir);
    expect((await bash.exec("printf ok", "", { onData: (data) => output.push(data) })).exitCode).toBe(0);
    expect(Buffer.concat(output).toString()).toContain("ok");
    // The test looked at the machine; the bot's commands run on the login PATH it found.
    expect(host.profile?.os).toBeTruthy();
    const pathOutput: Buffer[] = [];
    await bash.exec(`printf '%s' "$PATH"`, "", { onData: (data) => pathOutput.push(data) });
    expect(host.loginPath).toBeTruthy();
    expect(Buffer.concat(pathOutput).toString().trimEnd()).toBe(host.loginPath);
    const failureOutput: Buffer[] = [];
    expect((await bash.exec("printf compiler-error >&2; exit 7", "", { onData: (data) => failureOutput.push(data) })).exitCode).toBe(7);
    expect(Buffer.concat(failureOutput).toString()).toContain("compiler-error");
    const abortController = new AbortController();
    const aborted = bash.exec("sleep 300", "", { onData: () => undefined, signal: abortController.signal });
    await sleep(100);
    abortController.abort();
    await expect(aborted).rejects.toThrow("aborted");
    const afterAbort = await manager.exec("real", "pgrep -f '[s]leep 300'");
    expect(afterAbort.exitCode).not.toBe(0);
    await expect(bash.exec("sleep 300", "", { onData: () => undefined, timeout: 0.1 })).rejects.toThrow("timeout:0.1");
    const afterTimeout = await manager.exec("real", "pgrep -f '[s]leep 300'");
    expect(afterTimeout.exitCode).not.toBe(0);
  }, 20_000);

  it("stops a read, write or edit at once when the turn is stopped", async () => {
    const dir = join(remoteDir, "stop");
    mkdirSync(dir, { recursive: true });
    // Reading a FIFO nobody writes to never ends on its own.
    const fifo = join(dir, "never.fifo");
    await new Promise<void>((resolveResult, reject) => {
      const child = spawn("mkfifo", [fifo]);
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolveResult() : reject(new Error(`mkfifo exited ${String(code)}`)));
    });
    const stop = new AbortController();
    const started = Date.now();
    const reading = manager.readOperations("real", dir, stop.signal).readFile(fifo);
    setTimeout(() => stop.abort(), 300);
    await expect(reading).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(3_000);
    // The remote shell still waits on the FIFO; let it go.
    writeFileSync(fifo, "");
    // A stopped turn is not a broken machine.
    expect(host.status).not.toBe("error");
    const stopped = new AbortController();
    stopped.abort();
    await expect(manager.writeOperations("real", dir, stopped.signal).writeFile(join(dir, "a.txt"), "x")).rejects.toThrow(/abort/i);
    await expect(manager.editOperations("real", dir, stopped.signal).readFile(join(dir, "a.txt"))).rejects.toThrow(/abort/i);
    expect(existsSync(join(dir, "a.txt"))).toBe(false);
  }, 15_000);

  it("reads the head of a 2 GB file or /dev/zero without holding the rest in memory", async () => {
    const dir = join(remoteDir, "big-read");
    mkdirSync(dir, { recursive: true });
    const sparse = join(dir, "huge.log");
    // Sparse: 2 GB on paper, no disk.
    writeFileSync(sparse, "first line\n");
    truncateSync(sparse, 2 * 1024 ** 3);
    const sshTool = createSshTool({
      botId: "b",
      listHosts: () => [{ id: "real", name: "real", host: "127.0.0.1", port, user: host.user, dir }],
      ssh: manager,
    });
    type Context = Parameters<typeof sshTool.execute>[4];
    const readAction = async (path: string): Promise<string> => {
      const result = await sshTool.execute("call", { host: "real", action: "read", path }, undefined, undefined, undefined as unknown as Context);
      return result.content.map((part) => ("text" in part ? part.text : "")).join("");
    };
    // Sample memory while the reads run: a whole-file read would add gigabytes of Buffers.
    const before = process.memoryUsage();
    let peakBuffers = before.arrayBuffers;
    let peakRss = before.rss;
    const sampler = setInterval(() => {
      const now = process.memoryUsage();
      peakBuffers = Math.max(peakBuffers, now.arrayBuffers);
      peakRss = Math.max(peakRss, now.rss);
    }, 5);
    try {
      const head = await manager.readHead("real", dir, "huge.log", SSH_READ_HEAD_BYTES);
      expect(head.data.length).toBe(SSH_READ_HEAD_BYTES);
      expect(head.truncated).toBe(true);
      expect(head.size).toBe(2 * 1024 ** 3);
      const shown = await readAction("huge.log");
      expect(shown).toMatch(/^（文件共 2048\.0 MB，只读了开头 64\.0 KB；/u);
      expect(shown).toContain("first line");
      expect(shown.length).toBeLessThan(SSH_READ_HEAD_BYTES + 200);
      const endless = await readAction("/dev/zero");
      expect(endless).toMatch(/^（文件没有尽头（设备或管道），只读了开头 64\.0 KB；/u);
    } finally {
      clearInterval(sampler);
    }
    // A whole-file read would have pulled in gigabytes; three 64 KB heads stay in the noise.
    expect(peakBuffers - before.arrayBuffers).toBeLessThan(16 * 1024 * 1024);
    expect(peakRss - before.rss).toBeLessThan(128 * 1024 * 1024);
    // Whole-file reads (pi's read and edit) refuse instead of cutting what an edit would write back.
    await expect(manager.readOperations("real", dir).readFile(sparse)).rejects.toThrow("文件有 2048.0 MB，超过 16.0 MB 不整个读");
    await expect(manager.editOperations("real", dir).readFile("huge.log")).rejects.toThrow("文件有 2048.0 MB");
    await expect(manager.readOperations("real", dir).readFile("/dev/zero")).rejects.toThrow("文件没有尽头");
  }, 30_000);

  it("keeps permission bits and symlinks when a write replaces a file", async () => {
    const dir = join(remoteDir, "keep");
    mkdirSync(join(dir, "dotfiles"), { recursive: true });
    const write = manager.writeOperations("real", dir);
    const edit = manager.editOperations("real", dir);

    // An executable script edited over ssh still runs.
    const script = join(dir, "deploy.sh");
    writeFileSync(script, "#!/bin/sh\necho old\n");
    chmodSync(script, 0o755);
    await edit.writeFile(script, "#!/bin/sh\necho new\n");
    expect(statSync(script).mode & 0o7777).toBe(0o755);
    const ran = await manager.exec("real", "./deploy.sh", { cwd: dir });
    expect(ran.stdout.toString()).toBe("new\n");
    // A private file does not widen to the umask's default.
    const secret = join(dir, "token");
    writeFileSync(secret, "a");
    chmodSync(secret, 0o600);
    await write.writeFile(secret, "b");
    expect(statSync(secret).mode & 0o7777).toBe(0o600);

    // A link (stow style, relative, through a second link) stays a link; the file it points to changes.
    const real = join(dir, "dotfiles", "zshrc");
    writeFileSync(real, "old");
    chmodSync(real, 0o640);
    symlinkSync("dotfiles/zshrc", join(dir, "middle"));
    symlinkSync("middle", join(dir, ".zshrc"));
    await write.writeFile(join(dir, ".zshrc"), "new");
    expect(lstatSync(join(dir, ".zshrc")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, "middle")).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("new");
    expect(statSync(real).mode & 0o7777).toBe(0o640);
    // A link loop fails instead of spinning or replacing the link.
    symlinkSync("loop-b", join(dir, "loop-a"));
    symlinkSync("loop-a", join(dir, "loop-b"));
    await expect(write.writeFile(join(dir, "loop-a"), "x")).rejects.toThrow(/symbolic links/);
    expect(lstatSync(join(dir, "loop-a")).isSymbolicLink()).toBe(true);
    // upload overwrites the same way.
    const local = join(root, "keep-local.sh");
    writeFileSync(local, "#!/bin/sh\necho uploaded\n");
    await manager.upload("real", dir, local, "deploy.sh");
    expect((await manager.exec("real", "./deploy.sh", { cwd: dir })).stdout.toString()).toBe("uploaded\n");
    // A new file gets the default mode, and nothing is left behind.
    await write.writeFile(join(dir, "fresh.txt"), "x");
    expect(readdirSync(dir).filter((name) => name.includes("pibot-tmp"))).toEqual([]);
    expect(readdirSync(join(dir, "dotfiles")).filter((name) => name.includes("pibot-tmp"))).toEqual([]);
  }, 15_000);

  // sshd logs in as this user, so ~ is the real home: one uniquely named file, removed at the end.
  it("reads and writes ~/ paths in the login's home, through the ssh tool and the bound-machine tools", async () => {
    const home = await manager.homeDir("real");
    expect(realpathSync(home)).toBe(realpathSync(homedir()));
    const name = `.pibot-ssh-test-${randomBytes(6).toString("hex")}.txt`;
    const file = join(home, name);
    const inside = join(remoteDir, "home-test");
    mkdirSync(inside, { recursive: true });
    try {
      writeFileSync(file, "from home");
      expect((await manager.readHead("real", inside, `~/${name}`, 1024)).data.toString()).toBe("from home");
      // Writing stays inside the working directory: ~/x is outside this one, and nothing lands in <dir>/~.
      await expect(manager.writeOperations("real", inside).writeFile(`~/${name}`, "x")).rejects.toThrow("只能修改远程工作目录内的文件");
      expect(existsSync(join(inside, "~"))).toBe(false);
      await manager.writeOperations("real", home).writeFile(`~/${name}`, "written");
      expect(readFileSync(file, "utf8")).toBe("written");
      expect(existsSync(join(home, "~"))).toBe(false);

      // pi's own tools would turn ~ into this server's home; the bound machine's home is meant.
      const tools = createShellToolDefinitions({ botId: "b", cwd: inside, machine: { id: "real", name: "real", dir: home, ssh: manager } });
      const call = async (toolName: string, params: Record<string, unknown>): Promise<string> => {
        const tool = tools.find((candidate) => candidate.name === toolName);
        if (tool === undefined) throw new Error(`no ${toolName} tool`);
        type Context = Parameters<typeof tool.execute>[4];
        const result = await tool.execute("call", params, undefined, undefined, { cwd: home } as unknown as Context);
        return result.content.map((part) => ("text" in part ? part.text : "")).join("");
      };
      // A server home that differs from the machine's, as it does in production.
      const serverHome = process.env["HOME"];
      process.env["HOME"] = root;
      try {
        expect(await call("read", { path: `~/${name}` })).toContain("written");
        await call("edit", { path: `~/${name}`, edits: [{ oldText: "written", newText: "edited" }] });
      } finally {
        process.env["HOME"] = serverHome;
      }
      expect(readFileSync(file, "utf8")).toBe("edited");
    } finally {
      rmSync(file, { force: true });
    }
  }, 15_000);

  // Transfers stay inside the test's own temp tree: sshd is on this machine, so remote paths are local ones.
  it("moves binary files both ways intact, big ones too, and fails cleanly", async () => {
    const remoteRoot = join(remoteDir, "transfer");
    const local = join(root, "local");
    mkdirSync(local, { recursive: true });
    // Every byte value, NULs, CRLF and invalid UTF-8: what a text path would mangle.
    const binary = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, index) => index)), Buffer.from([13, 10, 0, 255]), randomBytes(4096)]);
    const source = join(local, "shot.png");
    writeFileSync(source, binary);
    const name = "截图 'quote' $x.png";
    const sent = await manager.upload("real", remoteRoot, source, `in/${name}`);
    expect(sent.bytes).toBe(binary.length);
    expect(sent.sha256).toBe((await fileDigest(source)).sha256);
    expect(readFileSync(join(remoteRoot, "in", name)).equals(binary)).toBe(true);
    const back = join(local, "back.png");
    const received = await manager.download("real", remoteRoot, `in/${name}`, back);
    expect(received.sha256).toBe(sent.sha256);
    expect(readFileSync(back).equals(binary)).toBe(true);

    // Tens of MB stream through without being held in memory as one command.
    const big = join(local, "big.bin");
    writeFileSync(big, randomBytes(40 * 1024 * 1024));
    const bigDigest = await fileDigest(big);
    expect((await manager.upload("real", remoteRoot, big, "big.bin")).sha256).toBe(bigDigest.sha256);
    const bigBack = join(local, "big-back.bin");
    expect((await manager.download("real", remoteRoot, "big.bin", bigBack)).bytes).toBe(bigDigest.bytes);
    expect((await fileDigest(bigBack)).sha256).toBe(bigDigest.sha256);

    // Missing remote file or directory, a directory instead of a file, a path outside the configured directory.
    await expect(manager.download("real", remoteRoot, "nope/file.bin", join(local, "x"))).rejects.toThrow("不存在");
    await expect(manager.download("real", remoteRoot, "in", join(local, "x"))).rejects.toThrow("不是普通文件");
    await expect(manager.upload("real", remoteRoot, source, "in")).rejects.toThrow("是个目录");
    await expect(manager.upload("real", remoteRoot, source, "../escape.png")).rejects.toThrow("只能修改远程工作目录内的文件");
    expect(existsSync(join(local, "x"))).toBe(false);
    // No permission on the remote side: the error says so and nothing is left behind.
    const locked = join(remoteRoot, "locked");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o500);
    const secret = join(remoteRoot, "secret.bin");
    writeFileSync(secret, "x");
    chmodSync(secret, 0o000);
    try {
      await expect(manager.upload("real", remoteRoot, source, "locked/a.png")).rejects.toThrow(/上传失败.*Permission denied/);
      expect(readdirSync(locked)).toEqual([]);
      await expect(manager.download("real", remoteRoot, "secret.bin", join(local, "secret.bin"))).rejects.toThrow("没有权限");
      expect(existsSync(join(local, "secret.bin"))).toBe(false);
    } finally {
      chmodSync(locked, 0o700);
      chmodSync(secret, 0o600);
    }
  }, 60_000);

  it("leaves no partial file on either side when the connection drops mid transfer", async () => {
    const proxy = await startCuttingProxy(port);
    const proxied: HostRecord = { ...host, id: "proxied", port: proxy.port };
    const viaProxy = new SshManager({ dataDir, getHost: () => proxied, listHosts: () => [proxied], updateHost: () => undefined });
    try {
      const remoteRoot = join(remoteDir, "cut");
      mkdirSync(remoteRoot, { recursive: true });
      const local = join(root, "cut-local");
      mkdirSync(local, { recursive: true });
      const big = join(local, "big.bin");
      writeFileSync(big, randomBytes(24 * 1024 * 1024));

      proxy.cutAfter(4 * 1024 * 1024, "up");
      await expect(viaProxy.upload("proxied", remoteRoot, big, "big.bin")).rejects.toThrow("上传中断：连接中断");
      // The remote shell sees EOF or a hangup and its trap removes the temp file.
      for (let attempt = 0; attempt < 40 && readdirSync(remoteRoot).length > 0; attempt += 1) await sleep(50);
      expect(readdirSync(remoteRoot)).toEqual([]);

      copyFileSync(big, join(remoteRoot, "big.bin"));
      proxy.cutAfter(4 * 1024 * 1024, "down");
      await expect(viaProxy.download("proxied", remoteRoot, "big.bin", join(local, "back.bin"))).rejects.toThrow("下载中断：连接中断");
      expect(readdirSync(local)).toEqual(["big.bin"]);

      // The next try opens a fresh connection and goes through.
      expect((await viaProxy.upload("proxied", remoteRoot, big, "again.bin")).bytes).toBe(24 * 1024 * 1024);
    } finally {
      await viaProxy.close();
      await proxy.close();
    }
  }, 60_000);

  it("reaches a machine through another one, and only through it", async () => {
    // The jump host is this sshd at 127.0.0.1; the target is the same sshd named "localhost", so it
    // gets its own control socket and pinned key, and is reached from the jump host with -W.
    const records = new Map<string, HostRecord>([
      ["jump", { ...host, id: "jump", name: "跳板", host: "127.0.0.1", dir: "~" }],
      ["inner", { ...host, id: "inner", name: "内网", host: "localhost", dir: "~", via: "jump" }],
    ]);
    const viaJump = new SshManager({ dataDir, getHost: (id) => records.get(id), listHosts: () => [...records.values()], updateHost: () => undefined });
    try {
      // A jump host that does not answer: the target is not reached, though it would be directly.
      records.set("jump", { ...records.get("jump")!, port: await freePort() });
      const blocked = await viaJump.exec("inner", "echo through").then((result) => result.stdout.toString(), () => "");
      expect(blocked).not.toContain("through");
      records.set("jump", { ...records.get("jump")!, port });
      const reached = await viaJump.exec("inner", "echo through");
      expect(reached.exitCode).toBe(0);
      expect(reached.stdout.toString()).toContain("through");
    } finally {
      await viaJump.close();
    }
  }, 30_000);

  it("detects a changed host key and repairs trust after reset", async () => {
    await manager.close();
    await stopSshd();
    const replacement = join(root, "replacement_key");
    await new Promise<void>((resolveResult, reject) => {
      const child = spawn("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", replacement]);
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolveResult() : reject(new Error(`ssh-keygen exited ${String(code)}`)));
    });
    copyFileSync(replacement, hostKey);
    copyFileSync(`${replacement}.pub`, `${hostKey}.pub`);
    await startSshd();
    host = { ...host, dir: "/" };
    const changed = await manager.test("real");
    expect(changed.ok).toBe(false);
    expect(changed.message).toContain("服务器指纹变了");
    const trusted = await manager.test("real", true);
    expect(trusted.ok).toBe(true);
  }, 15_000);
});
