import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SshManager,
  buildSshArgs,
  commandWrapper,
  controlPathFor,
  isDeadControlMaster,
  mapSshError,
  parseProbe,
  parseRemoteDigest,
  PROBE_SCRIPT,
  quotePosix,
  remoteDirArg,
  remotePathInside,
} from "./ssh.js";

const originalPath = process.env["PATH"];
const tempDirs: string[] = [];

afterEach(() => {
  if (originalPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = originalPath;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("remote SSH quoting and boundaries", () => {
  it.each([22, 2222])("finds and resets the known host key on port %s", async (port) => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-known-host-"));
    tempDirs.push(dataDir);
    const manager = new SshManager({ dataDir, getHost: () => undefined, updateHost: () => undefined });
    const host = { id: "h", name: "host", host: "example.com", port, user: "alice", dir: "/srv", hasOwnKey: false };
    const keyName = port === 22 ? host.host : `[${host.host}]:${String(port)}`;
    writeFileSync(manager.knownHostsPath, `${keyName} ${await manager.publicKey()}\n`);
    expect(await manager.fingerprint(host)).toMatch(/^SHA256:/);
    await manager.resetHostKey(host);
    expect(await manager.fingerprint(host)).toBeUndefined();
  });

  it("quotes POSIX values and preserves home expansion for directories", () => {
    for (const value of ["a b", "a'b", "a\"b", "a$b", "a`b", "中文", "-leading"]) {
      expect(quotePosix(value)).toBe(`'${value.replaceAll("'", "'\\''")}'`);
    }
    expect(remoteDirArg("~")).toBe('"$HOME"');
    expect(remoteDirArg("~/a b")).toBe('"$HOME"/\'a b\'');
    expect(remoteDirArg("/tmp/a b")).toBe("'/tmp/a b'");
  });

  it("rejects paths outside the remote workspace", () => {
    expect(remotePathInside("/srv/work", "/srv/work/a.txt")).toBe("/srv/work/a.txt");
    expect(remotePathInside("/srv/work", "/srv/work/a b")).toBe("/srv/work/a b");
    expect(() => remotePathInside("/srv/work", "/srv/work-other/a.txt")).toThrow("只能修改远程工作目录内的文件");
  });

  it("maps each known SSH failure", () => {
    expect(mapSshError("Permission denied (publickey).\n")).toContain("认证失败");
    expect(mapSshError("Connection timed out")).toBe("连不上：这台电脑可能关机、睡着了或不在同一个网络");
    expect(mapSshError("connect to host 100.64.0.2 port 22: No route to host")).toContain("睡着了");
    expect(mapSshError("Could not resolve hostname x")).toBe("找不到这台主机");
    expect(mapSshError("Connection refused")).toContain("连接被拒绝");
    expect(mapSshError("REMOTE HOST IDENTIFICATION HAS CHANGED!")).toContain("服务器指纹变了");
    expect(mapSshError("other failure")).toBe("other failure");
  });

  it("uses a short per-uid control socket fallback", () => {
    const normal = controlPathFor("/tmp/pibot");
    expect(normal.fallback).toBe(false);
    const fallback = controlPathFor("/" + "very-long-data-directory/".repeat(8));
    expect(fallback.fallback).toBe(true);
    expect(fallback.directory).toMatch(/pibot-[0-9]+|pibot-u$/);
    expect(fallback.controlPath.length).toBeLessThan(100);
  });

  it("builds safe SSH arguments", () => {
    const args = buildSshArgs(
      { id: "h", name: "Host", host: "example.com", port: 2200, user: "alice", dir: "/srv", hasOwnKey: false },
      { knownHosts: "/data/known_hosts", controlPath: "/data/cm", identityFile: "/data/id" },
    );
    expect(args).toContain("-F");
    expect(args).toContain("/dev/null");
    expect(args).toContain("ControlPath=/data/cm");
    expect(args.at(-1)).toBe("alice@example.com");
  });

  it("only treats a session-less 255 as a dead control master", () => {
    const stderr = (text: string): Buffer => Buffer.from(text);
    expect(isDeadControlMaster({ stdout: Buffer.alloc(0), stderr: stderr("mux_client_request_session: session request failed"), exitCode: 255 })).toBe(true);
    expect(isDeadControlMaster({ stdout: Buffer.alloc(0), stderr: stderr("Control socket connect(/x): Connection refused"), exitCode: 255 })).toBe(true);
    // The command may have run before the connection dropped; retrying would repeat it.
    expect(isDeadControlMaster({ stdout: Buffer.from("ok"), stderr: stderr("mux_client_request_session: read from master failed"), exitCode: 255 })).toBe(false);
    expect(isDeadControlMaster({ stdout: Buffer.alloc(0), stderr: stderr("Permission denied (publickey)"), exitCode: 255 })).toBe(false);
    expect(isDeadControlMaster({ stdout: Buffer.alloc(0), stderr: stderr("mux_client_request_session"), exitCode: 1 })).toBe(false);
  });
});

describe("the remote command wrapper without setsid", () => {
  /** Runs the wrapper as the remote login shell would, on a PATH without setsid (macOS), so the fallback runs. */
  function runWithoutSetsid(command: string): { stdout: string; stderr: string } {
    const bin = mkdtempSync(join(tmpdir(), "pibot-no-setsid-"));
    tempDirs.push(bin);
    symlinkSync("/bin/sh", join(bin, "sh"));
    const result = spawnSync("/bin/sh", ["-c", commandWrapper(command)], { env: { PATH: bin }, encoding: "utf8", timeout: 10_000 });
    return { stdout: result.stdout, stderr: result.stderr };
  }

  it.each([
    ["a heredoc", "while IFS= read -r line; do printf '%s\\n' \"$line\"; done <<'EOF'\nhello\nEOF"],
    ["a trailing semicolon", "printf 'hello\\n';"],
  ])("runs a command ending in %s as written", (_label, command) => {
    const { stdout, stderr } = runWithoutSetsid(command);
    expect(stdout).toBe("hello\n");
    expect(stderr).toMatch(/__PIBOT_REMOTE_PID__\d+:0\n/);
    expect(stderr).toContain("__PIBOT_REMOTE_EXIT__0");
  });
});

describe("remote bash conventions", () => {
  it("keeps command exit output and maps connection errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-conventions-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const fakeSsh = join(bin, "ssh");
    writeFileSync(fakeSsh, `#!/bin/sh
case "$*" in
  *connection-fail*) echo 'Connection refused' >&2; exit 255 ;;
  *sleep-forever*) echo '__PIBOT_REMOTE_PID__123:0' >&2; sleep 10; exit 0 ;;
  *) echo '__PIBOT_REMOTE_PID__123:0' >&2; echo 'compiler output' >&2; echo '__PIBOT_REMOTE_EXIT__7' >&2; exit 7 ;;
esac
`, { mode: 0o700 });
    chmodSync(fakeSsh, 0o700);
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const dataDir = join(root, "data");
    const keyDir = join(dataDir, "ssh", "keys");
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(join(keyDir, "h"), "not-used-by-stub");
    const host = { id: "h", name: "stub", host: "example", port: 22, user: "alice", dir: "/srv", hasOwnKey: true, status: "unknown" as const };
    const manager = new SshManager({ dataDir, getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    const chunks: Buffer[] = [];
    const result = await manager.bashOperations("h", "/srv").exec("failing", "", { onData: (data) => chunks.push(data) });
    expect(result.exitCode).toBe(7);
    expect(Buffer.concat(chunks).toString("utf8")).toContain("compiler output");
    await expect(manager.bashOperations("h", "/srv").exec("connection-fail", "", { onData: () => undefined })).rejects.toThrow("连接被拒绝");
  });

  it("uses pi's abort and timeout error conventions", async () => {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-abort-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const fakeSsh = join(bin, "ssh");
    writeFileSync(fakeSsh, `#!/bin/sh
case "$*" in *"pgrep -P"*|*"uname -s"*) exit 0 ;; esac
echo '__PIBOT_REMOTE_PID__123:0' >&2
sleep 10
`, { mode: 0o700 });
    chmodSync(fakeSsh, 0o700);
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "ssh", "keys"), { recursive: true });
    writeFileSync(join(dataDir, "ssh", "keys", "h"), "key");
    const host = { id: "h", name: "stub", host: "example", port: 22, user: "alice", dir: "/srv", hasOwnKey: true, status: "unknown" as const };
    const manager = new SshManager({ dataDir, getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    const controller = new AbortController();
    const aborted = manager.bashOperations("h", "/srv").exec("sleep-forever", "", { onData: () => undefined, signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toThrow("aborted");
    await expect(manager.bashOperations("h", "/srv").exec("sleep-forever", "", { onData: () => undefined, timeout: 0.01 })).rejects.toThrow("timeout:0.01");
    const runController = new AbortController();
    const started = Date.now();
    const run = manager.run("h", "sleep-forever", "/srv", 120, runController.signal);
    setTimeout(() => runController.abort(), 50);
    await expect(run).rejects.toThrow("aborted");
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect(manager.run("h", "sleep-forever", "/srv", 120, runController.signal)).rejects.toThrow("aborted");
  }, 20_000); // spawns several fake ssh processes; slow when the whole suite runs in parallel
});

describe("remote command stop conditions", () => {
  function makeFakeSsh(script: string): { dataDir: string; manager: SshManager } {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-stop-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const fakeSsh = join(bin, "ssh");
    writeFileSync(fakeSsh, script, { mode: 0o700 });
    chmodSync(fakeSsh, 0o700);
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "ssh", "keys"), { recursive: true });
    writeFileSync(join(dataDir, "ssh", "keys", "h"), "key");
    const host = { id: "h", name: "stub", host: "example", port: 22, user: "alice", dir: "/srv", hasOwnKey: true, status: "unknown" as const };
    const manager = new SshManager({ dataDir, getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    return { dataDir, manager };
  }

  it("reports a connection that drops mid command as interrupted", async () => {
    const { manager } = makeFakeSsh(`#!/bin/sh
case "$*" in *"kill -TERM --"*|*__pibot_kill_tree*) exit 0 ;; esac
echo '__PIBOT_REMOTE_PID__123:0' >&2
echo 'packages upgraded' >&2
echo 'Connection to example closed by remote host.' >&2
exit 255
`);
    const result = await manager.run("h", "reboot", "/srv", 120);
    expect(result.interrupted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.output.toString("utf8")).toContain("packages upgraded");
  });

  it("still fails loudly when the connection never came up", async () => {
    const { manager } = makeFakeSsh(`#!/bin/sh
echo 'Connection refused' >&2
exit 255
`);
    await expect(manager.run("h", "uptime", "/srv", 120)).rejects.toThrow("连接被拒绝");
  });

  it("names the local watchdog when a command outlives exec's deadline", async () => {
    const { manager } = makeFakeSsh(`#!/bin/sh
sleep 30
`);
    await expect(manager.exec("h", "slow", { timeout: 1 })).rejects.toThrow(/命令 1 秒没有结束.*可能还在远端运行/);
  });

  it("kills the local ssh on abort without waiting for the remote kill", async () => {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-abort-fast-"));
    tempDirs.push(root);
    const probed = join(root, "probed");
    const pidFile = join(root, "pid");
    // The remote kill hangs, so a stop that waited on it would blow the bound below.
    const { manager } = makeFakeSsh(`#!/bin/sh
case "$*" in
  *"kill -TERM --"*|*__pibot_kill_tree*) exec sleep 30 ;;
  *"uname -s"*) : > '${probed}'; exit 0 ;;
esac
echo $$ > '${pidFile}'
echo '__PIBOT_REMOTE_PID__123:0' >&2
sleep 30
`);
    const controller = new AbortController();
    const pending = manager.run("h", "sleep-forever", "/srv", 120, controller.signal);
    void pending.catch(() => undefined);
    // Abort once the command is running, not after a guessed delay: macOS checks a freshly written
    // executable on its first run, which can hold the screen probe for most of a second.
    await waitForFile(pidFile, 10_000, () =>
      existsSync(probed) ? "the screen probe finished, but the command never started" : "the screen probe never finished",
    );
    const aborted = Date.now();
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(Date.now() - aborted).toBeLessThan(2_000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);
});

/** Waits for a file the fake ssh writes; past the deadline, fails naming the step it stopped at. */
async function waitForFile(path: string, timeoutMs: number, stuckAt: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`waited ${String(timeoutMs)} ms for ${path}: ${stuckAt()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("file transfer checks", () => {
  it("reads the size and hash a remote digest printed", () => {
    const hash = "a".repeat(64);
    expect(parseRemoteDigest(`noise\n12 ${hash}\n`)).toEqual({ bytes: 12, sha256: hash });
    expect(parseRemoteDigest("12 \n")).toEqual({ bytes: 12 });
    expect(parseRemoteDigest("")).toBeUndefined();
  });

  /** An "ssh" that runs the command here but loses everything after the first 100 bytes each way. */
  function makeFileSsh(truncate = true): { manager: SshManager; dir: string } {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-cut-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const script = truncate
      ? `#!/bin/sh\nfor last; do :; done\nhead -c 100 | sh -c "$last" > "$0.out"; code=$?\nhead -c 100 "$0.out"; exit $code\n`
      : `#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n`;
    writeFileSync(join(bin, "ssh"), script, { mode: 0o700 });
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "ssh", "keys"), { recursive: true });
    writeFileSync(join(dataDir, "ssh", "keys", "h"), "key");
    const dir = join(root, "remote");
    mkdirSync(dir);
    const host = { id: "h", name: "stub", host: "example", port: 22, user: "alice", dir, hasOwnKey: true, status: "unknown" as const };
    const manager = new SshManager({ dataDir, getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    return { manager, dir };
  }

  it("refuses a short upload instead of keeping a truncated file", async () => {
    const { manager, dir } = makeFileSsh();
    const local = join(dir, "..", "photo.png");
    writeFileSync(local, Buffer.alloc(5000, 7));
    await expect(manager.upload("h", dir, local, "photo.png")).rejects.toThrow("上传校验不一致");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a short download instead of keeping a truncated file", async () => {
    const { manager, dir } = makeFileSsh();
    writeFileSync(join(dir, "report.pdf"), Buffer.alloc(5000, 7));
    const local = join(dir, "..", "report.pdf");
    await expect(manager.download("h", dir, "report.pdf", local)).rejects.toThrow("下载校验不一致");
    expect(existsSync(local)).toBe(false);
    expect(readdirSync(join(dir, "..")).filter((name) => name.includes("pibot-tmp"))).toEqual([]);
  });

  it("refuses writes, uploads and mkdir through symlinks outside the workspace", async () => {
    const { manager, dir } = makeFileSsh(false);
    const outside = join(dir, "..", "outside");
    mkdirSync(outside);
    const victim = join(outside, "victim");
    writeFileSync(victim, "original");
    symlinkSync(victim, join(dir, "file-link"));
    symlinkSync(outside, join(dir, "dir-link"));
    const write = manager.writeOperations("h", dir);
    await expect(write.writeFile(join(dir, "file-link"), "overwritten")).rejects.toThrow("只能修改远程工作目录内的文件");
    expect(readFileSync(victim, "utf8")).toBe("original");
    await expect(write.mkdir(join(dir, "dir-link", "new"))).rejects.toThrow("只能修改远程工作目录内的文件");
    await expect(manager.upload("h", dir, victim, "dir-link/uploaded")).rejects.toThrow("只能修改远程工作目录内的文件");
    expect(readdirSync(outside)).toEqual(["victim"]);
  });

  it("keeps symlinks inside the workspace and can create missing parents", async () => {
    const { manager, dir } = makeFileSsh(false);
    mkdirSync(join(dir, "actual"));
    writeFileSync(join(dir, "actual", "file"), "old");
    symlinkSync("actual/file", join(dir, "link"));
    const write = manager.writeOperations("h", dir);
    await write.writeFile(join(dir, "link"), "new");
    expect(readFileSync(join(dir, "actual", "file"), "utf8")).toBe("new");
    await write.writeFile(join(dir, "new", "parent", "file"), "created");
    expect(readFileSync(join(dir, "new", "parent", "file"), "utf8")).toBe("created");
    const missing = join(dir, "missing-workspace");
    await manager.writeOperations("h", missing).writeFile(join(missing, "file"), "x");
    expect(readFileSync(join(missing, "file"), "utf8")).toBe("x");
  });
});

describe("a command waiting on a system dialog", () => {
  function makeMac(): { manager: SshManager; looks: () => number } {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-dialog-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const count = join(root, "looks");
    // The first look (before the command) finds a password box that was already up; later
    // looks find a permission prompt the command brought up.
    writeFileSync(join(bin, "ssh"), `#!/bin/sh
case "$*" in
  *"uname -s"*) echo x >> '${count}'; echo os:Darwin; echo 'dialog:1 SecurityAgent'
    [ "$(wc -l < '${count}')" -gt 1 ] && echo 'dialog:2 UserNotificationCenter'; exit 0 ;;
  *"kill -TERM --"*|*__pibot_kill_tree*) exit 0 ;;
esac
echo '__PIBOT_REMOTE_PID__123:0' >&2
echo 'asking Chrome' >&2
sleep 30
`, { mode: 0o700 });
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "ssh", "keys"), { recursive: true });
    writeFileSync(join(dataDir, "ssh", "keys", "h"), "key");
    const host = { id: "h", name: "mac-mini", host: "example", port: 22, user: "alice", dir: "/srv", hasOwnKey: true, status: "unknown" as const };
    const manager = new SshManager({ dataDir, getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    return { manager, looks: () => readFileSync(count, "utf8").split("\n").filter(Boolean).length };
  }

  it("stops at the dialog the command brought up instead of waiting out the timeout", async () => {
    const { manager } = makeMac();
    const started = Date.now();
    const result = await manager.run("h", "osascript -e 'tell application \"Google Chrome\" to …'", "/srv", 120);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.dialog).toContain("mac-mini 的屏幕上弹出了系统提示框");
    expect(result.dialog).not.toContain("密码");
    expect(result.output.toString("utf8")).toContain("asking Chrome");
  }, 15_000);

  it("says the same through the bound-machine bash", async () => {
    const { manager } = makeMac();
    await expect(manager.bashOperations("h", "/srv").exec("osascript", "", { onData: () => undefined, timeout: 120 }))
      .rejects.toThrow(/弹出了系统提示框.*没有等到超时/);
  }, 15_000);

  it("looks once at a machine that is not a Mac, then never again", async () => {
    const root = mkdtempSync(join(tmpdir(), "pibot-ssh-linux-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const count = join(root, "looks");
    writeFileSync(join(bin, "ssh"), `#!/bin/sh
case "$*" in *__PIBOT_PATH__*) exit 0 ;; *"uname -s"*) echo x >> '${count}'; echo os:Linux; exit 0 ;; esac
echo '__PIBOT_REMOTE_PID__123:0' >&2; echo '__PIBOT_REMOTE_EXIT__0' >&2; exit 0
`, { mode: 0o700 });
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "ssh", "keys"), { recursive: true });
    writeFileSync(join(dataDir, "ssh", "keys", "h"), "key");
    const host = { id: "h", name: "box", host: "example", port: 22, user: "alice", dir: "/srv", hasOwnKey: true, status: "unknown" as const };
    const manager = new SshManager({ dataDir, getHost: () => host, listHosts: () => [host], updateHost: () => undefined });
    expect((await manager.run("h", "true", "/srv", 120)).exitCode).toBe(0);
    expect((await manager.run("h", "true", "/srv", 120)).exitCode).toBe(0);
    expect(readFileSync(count, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("password login", () => {
  it("adds pibot's key with an askpass password that never reaches the command line", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-ssh-pw-"));
    tempDirs.push(dataDir);
    const bin = join(dataDir, "bin");
    mkdirSync(bin);
    const seen = join(dataDir, "seen");
    // Fake ssh: records its args and what the askpass program answers.
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}.args'\n"$SSH_ASKPASS" > '${seen}.pw'\n[ "$(cat '${seen}.pw')" = "p@ss 'word" ] || { echo "Permission denied (password)." >&2; exit 255; }\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    const manager = new SshManager({ dataDir, getHost: () => undefined, updateHost: () => undefined });
    const host = { name: "h", host: "example.com", port: 22, user: "alice" };
    await manager.installKey(host, "p@ss 'word");
    const args = readFileSync(`${seen}.args`, "utf8");
    expect(args.indexOf("BatchMode=no")).toBeLessThan(args.indexOf("BatchMode=yes"));
    expect(args).toContain("authorized_keys");
    expect(args).toContain(await manager.publicKey());
    expect(args).not.toContain("p@ss");
    await expect(manager.installKey(host, "nope")).rejects.toThrow("密码不对");
    writeFileSync(join(bin, "ssh"), "#!/bin/sh\necho 'Permission denied (publickey).' >&2\nexit 255\n");
    await expect(manager.installKey(host, "any")).rejects.toThrow("不允许密码登录");
  });
});

describe("machine profile", () => {
  it("sees the machine through the login shell, the way the owner's terminal does", () => {
    // A plain ssh command gets the bare system PATH; the owner's tools are only on the login PATH.
    const root = mkdtempSync(join(tmpdir(), "pibot-probe-"));
    tempDirs.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), "#!/bin/sh\nprintf '{\\n  \"loggedIn\": true\\n}\\n'\n", { mode: 0o755 });
    writeFileSync(join(bin, "codex"), "#!/bin/sh\necho 'Not logged in'; exit 1\n", { mode: 0o755 });
    writeFileSync(join(bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
    // `$SHELL -lc '…'`: a login that prints a banner and puts the owner's bin first.
    const shell = join(root, "login-shell");
    writeFileSync(shell, `#!/bin/sh\necho 'Welcome: banner'\nPATH='${bin}':$PATH; export PATH\nexec /bin/sh -c "$2"\n`, { mode: 0o755 });
    const run = spawnSync("/bin/sh", ["-c", PROBE_SCRIPT], { cwd: root, env: { HOME: root, SHELL: shell, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, encoding: "utf8" });
    expect(run.status).toBe(0);
    const parsed = parseProbe(run.stdout);
    expect(parsed?.loginPath?.startsWith(`${bin}:`)).toBe(true);
    expect(parsed?.profile).toMatchObject({ claude: true, codex: false });
    expect(parsed?.profile.tools).toContain("node");
    expect(parsed?.profile.os).not.toBe("");
    expect(parsed?.profile.freeBytes).toBeGreaterThan(0);
  });

  it("reads a probe's lines and refuses output that is not one", () => {
    expect(parseProbe("path:/opt/homebrew/bin:/usr/bin\narch:x86_64\nos:Ubuntu 24.04.2 LTS\ngpu:NVIDIA GeForce RTX 4090\ntool:git\ntool:docker\nclaude:out\nfreekb:2048\n")).toEqual({
      profile: { os: "Ubuntu 24.04.2 LTS", arch: "x86_64", gpu: "NVIDIA GeForce RTX 4090", tools: ["git", "docker"], claude: false, freeBytes: 2048 * 1024 },
      loginPath: "/opt/homebrew/bin:/usr/bin",
    });
    expect(parseProbe("fish: Unknown command\n")).toBeUndefined();
  });
});
