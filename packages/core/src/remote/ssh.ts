import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import type { HostProfile } from "@pibot/protocol";
import type { HostRecord } from "../store/hosts-repo.js";
import { isAbortError, userAbortError } from "../abort.js";
import { formatSize } from "../tools/attach-file.js";
import { SCREEN_CHECK_SCRIPT, describeDialogs, parseScreenCheck, watchForDialogs, type ScreenCheck } from "./screen-check.js";

const execFileAsync = promisify(execFile);
const SOCKET_PATH_LIMIT = 100;
const PID_MARKER = "__PIBOT_REMOTE_PID__";
const EXIT_MARKER = "__PIBOT_REMOTE_EXIT__";
/** What a command stopped for a dialog says, here and in the ssh tool. */
export function dialogStopped(dialog: string): string {
  return `${dialog}。命令在等它，已经停止，没有等到超时。告诉主人去那台电脑上处理，处理完再重试。`;
}
/** The command started and then the connection went away: usually a reboot. */
export const SSH_INTERRUPTED = "连接中断，远端可能正在重启";

export interface RemoteHostLike {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  dir: string;
  hasOwnKey: boolean;
  /** id of the configured machine to go through */
  via?: string;
}

export interface RemoteExit {
  exitCode: number | null;
  signal?: string;
  stderr?: string;
  connectionError?: string;
  /** The command had started (its pid arrived) when the connection dropped. */
  interrupted?: boolean;
}

export interface RemoteRunResult {
  output: Buffer;
  exitCode: number | null;
  timedOut: boolean;
  /** The connection dropped after the command started: it may still be running. */
  interrupted?: boolean;
  /** A system dialog came up while the command ran; pibot stopped the command (sentence for the owner). */
  dialog?: string;
}

export interface RemoteProcess {
  readonly child: ChildProcess;
  readonly result: Promise<RemoteExit>;
  stop(): Promise<void>;
}

/** Whole-file reads (read, edit) refuse past this instead of holding a huge file in memory. */
export const REMOTE_FILE_MAX_BYTES = 16 * 1024 * 1024;

/** The head of a remote file. `size` is absent for what has none (a device, a pipe). */
export interface RemoteHead {
  data: Buffer;
  truncated: boolean;
  size?: number;
}

export function fileTooLarge(size: number | undefined): string {
  const total = size === undefined ? "没有尽头（设备或管道）" : `有 ${formatSize(size)}`;
  return `文件${total}，超过 ${formatSize(REMOTE_FILE_MAX_BYTES)} 不整个读：用命令 head、tail、sed -n 分段看`;
}

/** What the read tool can send to a vision model. */
const REMOTE_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"]);

export interface SshManagerOptions {
  dataDir: string;
  getHost: (id: string) => HostRecord | undefined;
  listHosts?: () => HostRecord[];
  updateHost: (id: string, patch: {
    status?: "unknown" | "ok" | "error";
    error?: string | null;
    fingerprint?: string | null;
    dir?: string;
    lastCheckedAt?: number | null;
    profile?: HostProfile | null;
    loginPath?: string | null;
  }) => void;
  now?: () => number;
}

export interface SshCommandOptions {
  cwd?: string;
  stdin?: string;
  /** Stream this local file into the command's stdin instead of `stdin`. */
  stdinFile?: string;
  /** Stream the command's stdout into this local file instead of buffering it. */
  stdoutFile?: string;
  timeout?: number;
  onData?: (data: Buffer) => void;
  signal?: AbortSignal;
}

export interface SshCommandResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
}

export function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Quote a remote working directory while preserving shell expansion of home. */
export function remoteDirArg(value: string): string {
  if (value === "~") return `"$HOME"`;
  if (value.startsWith("~/")) return `"$HOME"/${quotePosix(value.slice(2))}`;
  return quotePosix(value);
}

export const quoteRemotePath = quotePosix;

export function mapSshError(stderr: string, fallback = "SSH 连接失败"): string {
  const text = stderr.trim();
  if (/Permission denied \(publickey/i.test(text)) return "认证失败：服务器上还没有加入 BadBot 的公钥";
  // A drop after the session was up: reboots, restarted sshd and network changes all look like this.
  if (/closed by remote host|Connection closed|Broken pipe|Connection reset by peer|client_loop|packet_write_wait|Timeout, server .* not responding|kex_exchange_identification/i.test(text)) {
    return SSH_INTERRUPTED;
  }
  if (/timed? ?out|timeout|Connection timed out|No route to host|Network is unreachable|Host is down/i.test(text)) {
    return "连不上：这台电脑可能关机、睡着了或不在同一个网络";
  }
  if (/Could not resolve hostname/i.test(text)) return "找不到这台主机";
  if (/Connection refused/i.test(text)) return "连接被拒绝：端口不对或 sshd 没开";
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) {
    return "服务器指纹变了：确认机器重装过再点「重新信任」";
  }
  const first = text.split(/\r?\n/).find((line) => line.trim() !== "");
  return first?.trim() ?? fallback;
}

export function remotePathInside(base: string, target: string): string {
  const basePath = posix.normalize(base);
  const targetPath = posix.isAbsolute(target) ? posix.normalize(target) : posix.resolve(basePath, target);
  const relative = posix.relative(basePath, targetPath);
  // "..notes" is a file name, only ".." and "../x" leave the directory.
  const outside = relative === ".." || relative.startsWith("../");
  if (relative === "" || (!outside && !posix.isAbsolute(relative))) return targetPath;
  throw new Error(`只能修改远程工作目录内的文件（${base}）。`);
}

export function controlPathFor(dataDir: string): { directory: string; controlPath: string; fallback: boolean } {
  const preferred = join(dataDir, "ssh");
  const preferredPath = join(preferred, "cm-%C");
  // OpenSSH expands %C to a 40-character hash before binding the Unix socket.
  const expandedLength = preferredPath.replace("%C", "0".repeat(40)).length;
  if (expandedLength < SOCKET_PATH_LIMIT) {
    return { directory: preferred, controlPath: preferredPath, fallback: false };
  }
  // macOS's TMPDIR can itself be long. Keep the exported fallback directory
  // short; SshManager derives a host-specific literal socket name below,
  // avoiding the 40-byte %C expansion and OpenSSH's random collision suffix.
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  const directory = join(tmpdir(), `pibot-${uid}`);
  return { directory, controlPath: join(directory, "p"), fallback: true };
}

export function buildSshArgs(
  host: RemoteHostLike,
  options: { knownHosts: string; controlPath: string; identityFile: string; controlMaster?: boolean; proxyCommand?: string } = {
    knownHosts: "",
    controlPath: "",
    identityFile: "",
  },
): string[] {
  const args = [
    "-F", "/dev/null",
    "-o", "BatchMode=yes",
    "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `UserKnownHostsFile=${options.knownHosts}`,
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "LogLevel=ERROR",
  ];
  if (options.proxyCommand !== undefined) args.push("-o", `ProxyCommand=${options.proxyCommand}`);
  if (options.controlMaster !== false) {
    args.push("-o", "ControlMaster=auto", "-o", "ControlPersist=300", "-o", `ControlPath=${options.controlPath}`);
  }
  args.push("-i", options.identityFile, "-p", String(host.port), `${host.user}@${host.host}`);
  return args;
}

/** The multiplexing master is dead: ssh never opened a session, so nothing ran on the remote side. */
const DEAD_CONTROL_MASTER =
  /mux_client_request_session|mux_client_hello_exchange|Control socket connect.*(?:refused|No such file)|ControlSocket .* already exists/i;

export function isDeadControlMaster(result: SshCommandResult): boolean {
  if (result.exitCode !== 255 || result.stdout.length > 0) return false;
  return DEAD_CONTROL_MASTER.test(result.stderr.toString("utf8"));
}

/** What a file transfer moved, checked on both ends. `sha256` is absent when the remote had no hash tool. */
export interface FileTransfer {
  bytes: number;
  sha256?: string;
}

/** Size and SHA-256 of a local file, read as a stream. */
export async function fileDigest(path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    const data = chunk instanceof Buffer ? chunk : Buffer.from(String(chunk));
    hash.update(data);
    bytes += data.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * Sets $s (bytes) and $h (sha256, empty when the machine has none of the usual tools) for "$1".
 * Linux has sha256sum, macOS shasum, and openssl covers the rest.
 */
const REMOTE_DIGEST = `__pibot_digest() { s=$(wc -c < "$1" | tr -d ' ') || return 1; h=$({ sha256sum < "$1" || shasum -a 256 < "$1" || openssl dgst -sha256 < "$1"; } 2>/dev/null | grep -o '[0-9a-f]\\{64\\}' | head -n 1); }`;

/**
 * Where a write really lands and what it keeps. __pibot_resolve follows "$p" through symlinks to
 * the real file (a stow-managed dotfile stays a link); __pibot_mode gives "$2" the permission bits
 * of "$1" when it exists, so an executable script stays executable. GNU stat spells it -c %a,
 * BSD/macOS -f %Mp%Lp; a machine with neither keeps the old behaviour (default mode).
 */
const REMOTE_PLACE = [
  `__pibot_resolve() { n=0; while [ -L "$p" ]; do n=$((n + 1)); [ "$n" -le 40 ] || return 1; l=$(readlink -- "$p") || return 1; case $l in /*) p=$l ;; *) p=$(dirname -- "$p")/$l ;; esac; done; }`,
  `__pibot_mode() { [ -e "$1" ] || return 0; m=$(stat -c %a -- "$1" 2>/dev/null || stat -f %Mp%Lp -- "$1" 2>/dev/null) || return 0; chmod "$m" "$2"; }`,
].join("\n");

/** Resolve existing directory symlinks before allowing a write, including not-yet-created parents. */
const REMOTE_BOUNDARY = [
  "__pibot_physical() {",
  '  d=$1; suffix=',
  '  while [ ! -d "$d" ]; do',
  '    [ "$d" != / ] || return 1',
  '    suffix="/$(basename -- "$d")$suffix"; d=$(dirname -- "$d")',
  '  done',
  '  d=$(CDPATH= cd -- "$d" && pwd -P) || return 1',
  '  d="${d%/}$suffix"; printf "%s\\n" "${d:-/}"',
  "}",
  "__pibot_inside() {",
  '  b=$(__pibot_physical "$1") || return 1',
  '  r=$(__pibot_physical "$2") || return 1',
  '  [ "$b" = / ] && return 0',
  '  case "$r" in "$b"|"$b"/*) return 0 ;; esac',
  '  printf "%s\\n" "只能修改远程工作目录内的文件（$1）。" >&2; return 1',
  "}",
].join("\n");

/** "<bytes> <sha256>" from the last line REMOTE_DIGEST printed. */
export function parseRemoteDigest(stdout: string): FileTransfer | undefined {
  const lines = stdout.trim().split(/\r?\n/);
  const match = /^(\d+) ?([0-9a-f]{64})?$/.exec(lines[lines.length - 1]?.trim() ?? "");
  if (match === null) return undefined;
  return { bytes: Number(match[1]), ...(match[2] === undefined ? {} : { sha256: match[2] }) };
}

/** Big files get more time: at least two minutes, and no slower than 256 KB/s. */
function transferTimeoutSec(bytes: number): number {
  return Math.max(120, Math.ceil(bytes / (256 * 1024)));
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* best effort on Windows */ }
}

function closeQuietly(child: ChildProcess): void {
  if (!child.killed) child.kill("SIGTERM");
}

interface CaptureOptions {
  input?: string;
  inputFile?: string;
  outputFile?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** What the local watchdog says when it gives up on the connection. */
  timeoutMessage?: string;
  /** The caller's turn was stopped: drop the local ssh instead of waiting out the command. */
  signal?: AbortSignal;
}

/** The local ssh was dropped at the deadline; the remote command is not necessarily gone. */
export function commandTimeoutMessage(seconds: number): string {
  return `命令 ${String(seconds)} 秒没有结束，已经断开了连接，它可能还在远端运行。`;
}

async function captureProcess(
  command: string,
  args: string[],
  options: CaptureOptions = {},
): Promise<SshCommandResult> {
  const timeout = options.timeoutMs ?? 15_000;
  const timeoutMessage = options.timeoutMessage ?? "连接超时";
  return await new Promise<SshCommandResult>((resolveResult, reject) => {
    // With env set (password login), detach so ssh has no terminal and asks SSH_ASKPASS instead.
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(options.env === undefined ? {} : { env: options.env, detached: true }),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      closeQuietly(child);
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error(timeoutMessage)), timeout);
    const onAbort = (): void => fail(userAbortError());
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    // A file goes through pipe() so a slow disk or link holds the other side back instead of piling up in memory.
    const output = options.outputFile === undefined ? undefined : createWriteStream(options.outputFile, { mode: 0o600 });
    const written = output === undefined ? Promise.resolve() : new Promise<void>((resolveWritten) => {
      output.once("close", () => resolveWritten());
      output.once("error", fail);
    });
    if (output !== undefined) child.stdout?.pipe(output);
    else child.stdout?.on("data", (data: Buffer) => stdout.push(data));
    child.stderr?.on("data", (data: Buffer) => stderr.push(data));
    child.once("error", fail);
    child.once("close", (code) => {
      void written.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolveResult({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode: code });
      });
    });
    // The remote side may exit before it read everything (a failed mkdir): that EPIPE is its exit code's story.
    child.stdin?.on("error", () => undefined);
    if (options.inputFile !== undefined) {
      const input = createReadStream(options.inputFile);
      input.once("error", fail);
      if (child.stdin !== null) input.pipe(child.stdin);
    } else if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/**
 * One look at what a machine has. A command over ssh gets the bare system PATH (no .zprofile, so on
 * a Mac no Homebrew and no ~/.local/bin), so the login shell's PATH is taken first and the rest is
 * seen through it; the bot's commands get the same PATH. Claude Code is asked through the same ssh
 * session the bot would use: over ssh a Mac's keychain can be locked, and then it is not logged in.
 */
export const PROBE_SCRIPT = [
  `p=$("\${SHELL:-/bin/sh}" -lc 'printf "\\n__PIBOT_PATH__%s\\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^__PIBOT_PATH__//p' | tail -n 1)`,
  `if [ -n "$p" ]; then PATH=$p; export PATH; echo "path:$p"; fi`,
  `echo "arch:$(uname -m)"`,
  `if [ "$(uname -s)" = Darwin ]; then`,
  `  echo "os:macOS $(sw_vers -productVersion 2>/dev/null)"`,
  `  chip=$(sysctl -n machdep.cpu.brand_string 2>/dev/null); case $chip in Apple*) echo "gpu:$chip";; esac`,
  `elif [ -r /etc/os-release ]; then echo "os:$(. /etc/os-release; printf %s "\${PRETTY_NAME:-$NAME}")"`,
  `else echo "os:$(uname -sr)"; fi`,
  `if command -v nvidia-smi >/dev/null 2>&1; then g=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n 1); [ -n "$g" ] && echo "gpu:$g"; fi`,
  `for t in git docker node python3 go cargo uv; do command -v "$t" >/dev/null 2>&1 && echo "tool:$t"; done`,
  `if command -v claude >/dev/null 2>&1; then if claude auth status 2>/dev/null | grep -q '"loggedIn": *true'; then echo claude:in; else echo claude:out; fi; fi`,
  `if command -v codex >/dev/null 2>&1; then if codex login status >/dev/null 2>&1; then echo codex:in; else echo codex:out; fi; fi`,
  `df -Pk . 2>/dev/null | awk 'NR == 2 { print "freekb:" $4 }'`,
  "true",
].join("\n");

/** PROBE_SCRIPT's lines as a profile, and the login PATH; undefined when it did not run as expected. */
export function parseProbe(text: string): { profile: HostProfile; loginPath?: string } | undefined {
  const fields = new Map<string, string>();
  const tools: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const key = line.slice(0, at);
    const value = line.slice(at + 1).trim();
    if (key === "tool") tools.push(value);
    else if (value !== "") fields.set(key, value);
  }
  const os = fields.get("os");
  const arch = fields.get("arch");
  if (os === undefined || arch === undefined) return undefined;
  const gpu = fields.get("gpu");
  const claude = fields.get("claude");
  const codex = fields.get("codex");
  const freeKb = Number(fields.get("freekb"));
  const loginPath = fields.get("path");
  return {
    profile: {
      os,
      arch,
      ...(gpu === undefined ? {} : { gpu }),
      tools,
      ...(claude === undefined ? {} : { claude: claude === "in" }),
      ...(codex === undefined ? {} : { codex: codex === "in" }),
      ...(Number.isFinite(freeKb) && fields.has("freekb") ? { freeBytes: freeKb * 1024 } : {}),
    },
    ...(loginPath === undefined ? {} : { loginPath }),
  };
}

export function commandWrapper(command: string): string {
  // Without setsid (macOS) the command still runs as its own `sh -c` argument: pasted in front of `&`,
  // a heredoc's closing line, a trailing `;` or `&`, or a trailing comment would swallow the wrapper.
  const fallback = `sh -c ${quotePosix(`sh -c ${quotePosix(command)} & __pibot_child=$!; trap 'kill -TERM "$__pibot_child" 2>/dev/null || true' TERM INT HUP; wait "$__pibot_child"; exit $?`)} & __pibot_pid=$!; __pibot_group=0`;
  const inner = `if command -v setsid >/dev/null 2>&1; then setsid sh -c ${quotePosix(command)} & __pibot_pid=$!; __pibot_group=1; else ${fallback}; fi; trap 'kill -TERM "$__pibot_pid" 2>/dev/null || true' TERM INT HUP; printf '${PID_MARKER}%s:%s\\n' "$__pibot_pid" "$__pibot_group" >&2; wait "$__pibot_pid"; __pibot_exit=$?; printf '\\n${EXIT_MARKER}%s\\n' "$__pibot_exit" >&2; exit "$__pibot_exit"`;
  return `sh -c ${quotePosix(inner)}`;
}

function asRemoteHost(host: HostRecord): RemoteHostLike {
  return {
    id: host.id,
    name: host.name,
    host: host.host,
    port: host.port,
    user: host.user,
    dir: host.dir,
    hasOwnKey: host.hasOwnKey,
    ...(host.via === undefined ? {} : { via: host.via }),
  };
}

export class SshManager {
  private readonly dataDir: string;
  private readonly getHost: SshManagerOptions["getHost"];
  private readonly listHosts: () => HostRecord[];
  private readonly updateHost: SshManagerOptions["updateHost"];
  private readonly now: () => number;
  private readonly sshDir: string;
  private readonly keysDir: string;
  private readonly knownHosts: string;
  private readonly control: ReturnType<typeof controlPathFor>;
  private identityPromise: Promise<string> | undefined;
  /** Hosts whose `uname -s` came back as something other than Darwin: no dialogs to watch. */
  private readonly noDialogs = new Set<string>();
  private readonly homes = new Map<string, string>();
  /** Addresses whose profile was looked at by this process, so a machine that fails it is not asked again on every command. */
  private readonly probed = new Set<string>();

  constructor(options: SshManagerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.getHost = options.getHost;
    this.listHosts = options.listHosts ?? (() => []);
    this.updateHost = options.updateHost;
    this.now = options.now ?? Date.now;
    this.sshDir = join(this.dataDir, "ssh");
    this.keysDir = join(this.sshDir, "keys");
    this.knownHosts = join(this.sshDir, "known_hosts");
    this.control = controlPathFor(this.dataDir);
    ensurePrivateDir(this.sshDir);
    ensurePrivateDir(this.keysDir);
    ensurePrivateDir(this.control.directory);
  }

  get publicKeyPath(): string { return join(this.sshDir, "id_ed25519.pub"); }
  get knownHostsPath(): string { return this.knownHosts; }
  get controlDirectory(): string { return this.control.directory; }

  async publicKey(): Promise<string> {
    const key = await this.ensureIdentity();
    const publicPath = `${key}.pub`;
    return readFileSync(publicPath, "utf8").trim();
  }

  async ensureIdentity(): Promise<string> {
    if (this.identityPromise !== undefined) return this.identityPromise;
    this.identityPromise = (async () => {
      const privatePath = join(this.sshDir, "id_ed25519");
      if (!existsSync(privatePath)) {
        await execFileAsync("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", "pibot", "-f", privatePath], { timeout: 15_000 });
      } else if (!existsSync(`${privatePath}.pub`)) {
        const derived = await execFileAsync("ssh-keygen", ["-y", "-f", privatePath], { timeout: 10_000 });
        writeFileSync(`${privatePath}.pub`, `${String(derived.stdout).trim()} pibot\n`, { mode: 0o644 });
      }
      try { chmodSync(privatePath, 0o600); chmodSync(`${privatePath}.pub`, 0o644); } catch { /* best effort */ }
      return privatePath;
    })();
    try { return await this.identityPromise; } catch (error) { this.identityPromise = undefined; throw error; }
  }

  async validatePrivateKey(value: string): Promise<void> {
    const dir = join(tmpdir(), `pibot-key-${createHash("sha256").update(value).digest("hex").slice(0, 12)}`);
    ensurePrivateDir(dir);
    const file = join(dir, "key");
    try {
      writeFileSync(file, value, { mode: 0o600 });
      chmodSync(file, 0o600);
      await execFileAsync("ssh-keygen", ["-y", "-f", file], { timeout: 10_000 });
    } catch {
      throw new Error("私钥无效");
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  async storePrivateKey(hostId: string, value: string): Promise<void> {
    await this.validatePrivateKey(value);
    ensurePrivateDir(this.keysDir);
    const path = join(this.keysDir, hostId);
    writeFileSync(path, value, { mode: 0o600 });
    chmodSync(path, 0o600);
  }

  /**
   * Log in once with a password and append pibot's public key to the machine's authorized_keys
   * (what ssh-copy-id does). The password is handed to ssh through a throwaway askpass script and
   * an env var; it is never stored or logged.
   */
  async installKey(host: Omit<RemoteHostLike, "id" | "dir" | "hasOwnKey">, password: string): Promise<void> {
    const key = await this.publicKey();
    await this.jumpKeyReady(host);
    const dir = mkdtempSync(join(tmpdir(), "pibot-askpass-"));
    try {
      const askpass = join(dir, "askpass");
      // The marker tells "password refused" (asked, then 255) from "no password login at all".
      writeFileSync(askpass, "#!/bin/sh\n: > \"$0.asked\"\nprintf '%s\\n' \"$PIBOT_SSH_PASSWORD\"\n", { mode: 0o700 });
      const target = { ...host, id: "", dir: "~", hasOwnKey: false };
      // ssh keeps the first value of an option, so these override BatchMode=yes below.
      const args = [
        "-o", "BatchMode=no",
        "-o", "PubkeyAuthentication=no",
        "-o", "PreferredAuthentications=password,keyboard-interactive",
        "-o", "NumberOfPasswordPrompts=1",
        ...buildSshArgs(target, { knownHosts: this.knownHosts, controlPath: "", identityFile: "/dev/null", controlMaster: false, ...this.proxyFor(host) }),
        `umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF ${quotePosix(key)} ~/.ssh/authorized_keys || printf '%s\\n' ${quotePosix(key)} >> ~/.ssh/authorized_keys)`,
      ];
      const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: process.env["HOME"] ?? dir,
        DISPLAY: process.env["DISPLAY"] ?? "pibot",
        SSH_ASKPASS: askpass,
        SSH_ASKPASS_REQUIRE: "force",
        PIBOT_SSH_PASSWORD: password,
      };
      const result = await captureProcess("ssh", args, { timeoutMs: 20_000, env });
      if (result.exitCode === 0) return;
      const stderr = result.stderr.toString("utf8");
      if (result.exitCode !== 255) throw new Error(`登录成功，但没能写入 ~/.ssh/authorized_keys：${mapSshError(stderr, "未知错误")}`);
      if (existsSync(`${askpass}.asked`)) throw new Error("密码不对");
      if (/Permission denied/i.test(stderr)) throw new Error("这台电脑不允许密码登录，请改用公钥（高级设置）");
      throw new Error(mapSshError(stderr));
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  private async identityFor(host: RemoteHostLike): Promise<string> {
    await this.jumpKeyReady(host);
    if (!host.hasOwnKey) return this.ensureIdentity();
    const path = join(this.keysDir, host.id);
    if (!existsSync(path)) throw new Error("这台机器的私钥不存在");
    return path;
  }

  private controlPathForHost(host: RemoteHostLike): string {
    // A literal per-host name, not OpenSSH's %C: the multiplexing socket has to be removable when
    // the master turns out to be half-dead, and %C only expands inside ssh.
    return join(this.control.directory, `cm-${createHash("sha256").update(`${host.user}@${host.host}:${host.port}`).digest("hex").slice(0, 10)}`);
  }

  private argsFor(host: RemoteHostLike, identity: string, controlMaster = true): string[] {
    return buildSshArgs(host, {
      knownHosts: this.knownHosts,
      controlPath: this.controlPathForHost(host),
      identityFile: identity,
      controlMaster,
      ...this.proxyFor(host),
    });
  }

  /** The jump host's ssh below uses BadBot's own key unless it has its own: make sure that one exists. */
  private async jumpKeyReady(host: { via?: string }): Promise<void> {
    const jump = host.via === undefined ? undefined : this.getHost(host.via);
    if (jump !== undefined && !jump.hasOwnKey) await this.ensureIdentity();
  }

  /**
   * For a machine reached through another: a ProxyCommand that runs the jump host's own ssh (its
   * key, the same pinned known_hosts, no ~/.ssh/config) and forwards to the target with -W. One hop:
   * the jump host itself connects directly.
   */
  private proxyFor(host: { via?: string }): { proxyCommand?: string } {
    if (host.via === undefined) return {};
    const jump = this.getHost(host.via);
    if (jump === undefined) throw new Error("经由的那台电脑已不在设置里");
    const args = buildSshArgs(asRemoteHost(jump), {
      knownHosts: this.knownHosts,
      controlPath: "",
      identityFile: jump.hasOwnKey ? join(this.keysDir, jump.id) : join(this.sshDir, "id_ed25519"),
      controlMaster: false,
    });
    const destination = args.pop() ?? "";
    // ssh expands %-tokens in a ProxyCommand and runs it through a shell: escape and quote ours,
    // keep the target's own %h:%p.
    const quoted = ["ssh", ...args, "-W", "%h:%p", destination]
      .map((arg) => (arg === "%h:%p" ? arg : quotePosix(arg.replaceAll("%", "%%"))));
    return { proxyCommand: quoted.join(" ") };
  }

  async resetHostKey(host: RemoteHostLike): Promise<void> {
    ensurePrivateDir(this.sshDir);
    const keyName = host.port === 22 ? host.host : `[${host.host}]:${String(host.port)}`;
    try { await execFileAsync("ssh-keygen", ["-R", keyName, "-f", this.knownHosts], { timeout: 10_000 }); } catch { /* absent entries are fine */ }
  }

  async fingerprint(host: RemoteHostLike): Promise<string | undefined> {
    try {
      const keyName = host.port === 22 ? host.host : `[${host.host}]:${String(host.port)}`;
      const result = await execFileAsync("ssh-keygen", ["-F", keyName, "-l", "-f", this.knownHosts], { timeout: 10_000 });
      const match = String(result.stdout).match(/SHA256:[A-Za-z0-9+/=]+/);
      return match?.[0];
    } catch { return undefined; }
  }

  async test(id: string, resetHostKey = false): Promise<{ ok: true; host: HostRecord; message: string } | { ok: false; host: HostRecord; message: string }> {
    const current = this.getHost(id);
    if (current === undefined) throw new Error("找不到远程机器");
    const host = asRemoteHost(current);
    if (resetHostKey) await this.resetHostKey(host);
    try {
      const result = await this.exec(id, `cd ${remoteDirArg(host.dir)} && pwd`);
      if (result.exitCode !== 0) throw new Error(mapSshError(result.stderr.toString("utf8")));
      const dir = result.stdout.toString("utf8").trim().split(/\r?\n/).pop()?.trim();
      if (dir === undefined || dir === "" || !posix.isAbsolute(dir)) throw new Error("远程工作目录无效");
      const fingerprint = await this.fingerprint(host);
      this.updateHost(id, { status: "ok", error: null, dir, fingerprint: fingerprint ?? null, lastCheckedAt: this.now() });
      await this.probe(id);
      const updated = this.getHost(id);
      if (updated === undefined) throw new Error("找不到远程机器");
      return { ok: true, host: updated, message: "连接成功" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.updateHost(id, { status: "error", error: message, lastCheckedAt: this.now() });
      const updated = this.getHost(id) ?? current;
      return { ok: false, host: updated, message };
    }
  }

  async exec(id: string, command: string, options: SshCommandOptions = {}): Promise<SshCommandResult> {
    const current = this.getHost(id);
    if (current === undefined) throw new Error("找不到远程机器");
    const host = asRemoteHost(current);
    const identity = await this.identityFor(host);
    const commandText = options.cwd === undefined ? command : `cd ${remoteDirArg(options.cwd)} && ${command}`;
    const run = (controlMaster: boolean): Promise<SshCommandResult> =>
      captureProcess("ssh", [...this.argsFor(host, identity, controlMaster), commandText], {
        ...(options.stdin === undefined ? {} : { input: options.stdin }),
        ...(options.stdinFile === undefined ? {} : { inputFile: options.stdinFile }),
        ...(options.stdoutFile === undefined ? {} : { outputFile: options.stdoutFile }),
        timeoutMs: (options.timeout ?? 120) * 1000,
        timeoutMessage: commandTimeoutMessage(options.timeout ?? 120),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    try {
      let result = await run(true);
      // A half-dead multiplexing master accepts the connection and then refuses every session, so
      // ssh exits 255 without ever starting the command. Drop the socket and go direct, once.
      if (isDeadControlMaster(result)) {
        try { rmSync(this.controlPathForHost(host), { force: true }); } catch { /* best effort */ }
        result = await run(false);
      }
      if (result.exitCode === 0) this.updateHost(id, { status: "ok", error: null, lastCheckedAt: this.now() });
      if (result.exitCode === 255) this.updateHost(id, { status: "error", error: mapSshError(result.stderr.toString("utf8")), lastCheckedAt: this.now() });
      return result;
    } catch (error) {
      // A stopped turn says nothing about the machine.
      if (isAbortError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.updateHost(id, { status: "error", error: mapSshError(message), lastCheckedAt: this.now() });
      throw new Error(mapSshError(message));
    }
  }

  spawn(id: string, command: string, cwd: string, onData: (data: Buffer) => void): RemoteProcess {
    // "~" works before the first connection test resolved the directory (remoteDirArg expands it).
    if (cwd !== "~" && !cwd.startsWith("~/")) this.assertRemoteCwd(cwd);
    const current = this.getHost(id);
    if (current === undefined) throw new Error("找不到远程机器");
    const host = asRemoteHost(current);
    let resolvePid: () => void = () => undefined;
    const pidReady = new Promise<void>((resolveResult) => { resolvePid = resolveResult; });
    const state: { pid?: number; group?: boolean; child?: ChildProcess; stopRequested?: boolean } = {};
    const resultPromise = (async (): Promise<RemoteExit> => {
      const identity = await this.identityFor(host);
      const onPath = await this.withLoginPath(id, `cd ${remoteDirArg(cwd)} && ${command}`);
      const child = spawn("ssh", [...this.argsFor(host, identity), commandWrapper(onPath)], {
        stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true,
      });
      state.child = child;
      const stderrChunks: Buffer[] = [];
      let pending = "";
      let exitMarker: number | undefined;
      const handle = (data: Buffer, isError: boolean): void => {
        const text = pending + data.toString("utf8");
        const lines = text.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const marker = line.match(new RegExp(`^${PID_MARKER}(\\d+):(0|1)$`));
          const exit = line.match(new RegExp(`^${EXIT_MARKER}(\\d+)$`));
          if (marker !== null) {
            state.pid = Number(marker[1]);
            state.group = marker[2] === "1";
            resolvePid();
            if (state.stopRequested) void this.killRemote(host, state.pid, state.group === true);
          } else if (exit !== null) {
            exitMarker = Number(exit[1]);
          } else {
            const output = Buffer.from(`${line}\n`);
            if (isError) stderrChunks.push(output);
            onData(output);
          }
        }
      };
      child.stdout?.on("data", (data: Buffer) => onData(data));
      child.stderr?.on("data", (data: Buffer) => handle(data, true));
      return await new Promise<RemoteExit>((resolveResult, reject) => {
        child.once("error", (error) => {
          resolvePid();
          resolveResult({ exitCode: null, stderr: error.message, connectionError: mapSshError(error.message) });
        });
        child.once("close", (code, signal) => {
          resolvePid();
          if (pending !== "") { const output = Buffer.from(pending); stderrChunks.push(output); onData(output); }
          const stderr = Buffer.concat(stderrChunks).toString("utf8");
          // A stop pibot asked for can cut the exit marker off; that is not a broken connection.
          const connectionError = exitMarker === undefined && state.stopRequested !== true ? mapSshError(stderr) : undefined;
          // The pid arrived, so ssh was in and the session died under the command: reboot, restarted sshd, network.
          const interrupted = connectionError !== undefined && state.pid !== undefined;
          if (connectionError === undefined) {
            if (state.stopRequested !== true) this.updateHost(id, { status: "ok", error: null, lastCheckedAt: this.now() });
          } else this.updateHost(id, { status: "error", error: connectionError, lastCheckedAt: this.now() });
          resolveResult({
            exitCode: exitMarker ?? code,
            ...(signal === null ? {} : { signal }),
            stderr,
            ...(connectionError === undefined ? {} : { connectionError }),
            ...(interrupted ? { interrupted: true } : {}),
          });
        });
      });
    })();
    const processHandle: RemoteProcess = { get child(): ChildProcess {
      if (state.child === undefined) throw new Error("远程进程尚未启动");
      return state.child;
    }, result: resultPromise, stop: async (): Promise<void> => {
      state.stopRequested = true;
      if (state.pid === undefined) {
        await Promise.race([pidReady, new Promise<void>((resolveResult) => setTimeout(resolveResult, 3_000))]);
      }
      const pid = state.pid;
      const group = state.group === true;
      // Drop the local ssh first: stopping a turn must not wait on the remote kill, and the remote
      // kill rides its own connection. The remote side is best effort — a machine that is
      // rebooting, or a command that ignored TERM, may still be running.
      const child = state.child;
      if (child !== undefined && !child.killed) {
        if (child.pid !== undefined && process.platform !== "win32") {
          try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
        } else child.kill("SIGTERM");
      }
      if (pid !== undefined) void this.killRemote(host, pid, group);
    } };
    void resultPromise.then(() => undefined, () => undefined);
    return processHandle;
  }

  private async killRemote(host: RemoteHostLike, pid: number, group: boolean): Promise<void> {
    try {
      const identity = await this.identityFor(host);
      const target = group ? `-${String(pid)}` : String(pid);
      // `kill -TERM -- -pgid` is "Illegal number" to dash, a login shell on Debian and Ubuntu: the
      // command kept running and ssh, holding its output, never returned. `-s TERM` parses everywhere.
      const command = group
        ? `kill -s TERM -- ${target}`
        : `__pibot_kill_tree() { for __pibot_child in $(pgrep -P "$1" 2>/dev/null); do __pibot_kill_tree "$__pibot_child"; done; kill -TERM "$1" 2>/dev/null || true; }; __pibot_kill_tree ${String(pid)}`;
      await captureProcess("ssh", [...this.argsFor(host, identity), command], { timeoutMs: 5_000 });
    } catch { /* the command may have already exited */ }
  }

  async close(): Promise<void> {
    const hosts = this.getAllHosts();
    for (const host of hosts) {
      try {
        const identity = await this.identityFor(asRemoteHost(host));
        await captureProcess("ssh", [...this.argsFor(asRemoteHost(host), identity).slice(0, -1), "-O", "exit", `${host.user}@${host.host}`], { timeoutMs: 5_000 });
      } catch { /* shutdown should not be blocked by a dead host */ }
    }
  }

  private getAllHosts(): HostRecord[] {
    // SshManager deliberately only needs a lookup for normal use. The caller can
    // return all hosts by reserving an empty id; the main wiring supplies this.
    return this.optionsListHosts();
  }

  private optionsListHosts(): HostRecord[] {
    return this.listHosts();
  }

  /**
   * The first `maxBytes` of a file and its size. The remote side cuts with head -c, so a
   * multi-GB log or /dev/zero costs `maxBytes` here, not the whole file.
   */
  async readHead(id: string, cwd: string, remotePath: string, maxBytes: number, signal?: AbortSignal): Promise<RemoteHead> {
    this.assertRemoteCwd(cwd);
    const path = await this.resolvePath(id, cwd, remotePath, signal);
    // Size first (only a regular file has one: wc on a device never ends), then one byte past the cut.
    const script = `p=${quotePosix(path)}; [ -d "$p" ] && exit 4; if [ -f "$p" ]; then wc -c < "$p" | tr -d ' '; else echo -; fi; head -c ${String(maxBytes + 1)} < "$p"`;
    const result = await this.exec(id, script, signal === undefined ? {} : { signal });
    if (result.exitCode === 4) throw new Error(`${path} 是个目录`);
    if (result.exitCode !== 0) throw new Error(mapSshError(result.stderr.toString("utf8"), "读取远程文件失败"));
    const newline = result.stdout.indexOf(10);
    if (newline < 0) throw new Error("读取远程文件失败");
    const sizeText = result.stdout.subarray(0, newline).toString("utf8");
    const data = result.stdout.subarray(newline + 1);
    return {
      data: data.subarray(0, maxBytes),
      truncated: data.length > maxBytes,
      ...(/^\d+$/.test(sizeText) ? { size: Number(sizeText) } : {}),
    };
  }

  readOperations(id: string, cwd: string, signal?: AbortSignal): ReadOperations {
    const options = signal === undefined ? {} : { signal };
    return {
      readFile: async (absolutePath) => {
        const head = await this.readHead(id, cwd, absolutePath, REMOTE_FILE_MAX_BYTES, signal);
        if (head.truncated) throw new Error(fileTooLarge(head.size));
        return head.data;
      },
      access: async (absolutePath) => {
        this.assertRemoteCwd(cwd);
        const path = await this.resolvePath(id, cwd, absolutePath, signal);
        const result = await this.exec(id, `test -r ${quotePosix(path)}`, options);
        if (result.exitCode !== 0) throw new Error(mapSshError(result.stderr.toString("utf8"), "远程文件不可读"));
      },
      detectImageMimeType: async (absolutePath) => {
        this.assertRemoteCwd(cwd);
        const path = await this.resolvePath(id, cwd, absolutePath, signal);
        // bmp is not a standard IANA type, so ask file(1) instead of guessing from the extension;
        // a machine without file(1) simply reports nothing and the read falls back to text.
        const result = await this.exec(id, `file --mime-type -b -- ${quotePosix(path)}`, options).catch((error: unknown) => {
          if (isAbortError(error)) throw error;
          return undefined;
        });
        if (result === undefined || result.exitCode !== 0) return null;
        const mime = result.stdout.toString("utf8").trim().toLowerCase();
        return REMOTE_IMAGE_MIME.has(mime) ? mime : null;
      },
    };
  }

  writeOperations(id: string, cwd: string, signal?: AbortSignal): WriteOperations {
    const options = signal === undefined ? {} : { signal };
    return {
      mkdir: async (dir) => {
        this.assertRemoteCwd(cwd);
        const path = remotePathInside(cwd, await this.resolvePath(id, cwd, dir, signal));
        const script = [
          REMOTE_BOUNDARY,
          `__pibot_inside ${quotePosix(cwd)} ${quotePosix(path)} || exit 6`,
          `mkdir -p -- ${quotePosix(path)}`,
        ].join("\n");
        const result = await this.exec(id, `sh -c ${quotePosix(script)}`, options);
        if (result.exitCode !== 0) throw new Error(mapSshError(result.stderr.toString("utf8"), "创建远程目录失败"));
      },
      writeFile: async (absolutePath, content) => {
        this.assertRemoteCwd(cwd);
        const path = remotePathInside(cwd, await this.resolvePath(id, cwd, absolutePath, signal));
        const data = Buffer.from(content, "utf8");
        const expected = { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
        const { result } = await this.place(id, cwd, path, { stdin: content }, expected, signal);
        if (result.exitCode === 0) return;
        if (result.exitCode === 255) throw new Error(`写入中断：${mapSshError(result.stderr.toString("utf8"), SSH_INTERRUPTED)}。原文件没有被改动，重试即可`);
        if (result.exitCode === 3) throw new Error("写入校验不一致：远端收到的内容不完整，原文件没有被改动，重试一次");
        if (result.exitCode === 4) throw new Error(`${path} 是个目录`);
        throw new Error(mapSshError(result.stderr.toString("utf8"), "写入远程文件失败"));
      },
    };
  }

  /**
   * Stream `input` into a temp file next to the real target, check size and SHA-256 there, and
   * only then move it into place with the old file's permission bits: a dropped connection, a
   * stop or a short write never leaves a truncated file under the real name. A symlink is
   * followed, so the file it points to is the one replaced. Exit 3: mismatch, 4: a directory.
   */
  private async place(
    id: string,
    cwd: string,
    path: string,
    input: { stdin: string } | { stdinFile: string },
    expected: { bytes: number; sha256: string },
    signal?: AbortSignal,
  ): Promise<{ result: SshCommandResult; remote: FileTransfer | undefined }> {
    const script = [
      REMOTE_DIGEST,
      REMOTE_PLACE,
      REMOTE_BOUNDARY,
      `p=${quotePosix(path)}`,
      `__pibot_inside ${quotePosix(cwd)} "$p" || exit 6`,
      `mkdir -p -- ${quotePosix(posix.dirname(path))} || exit 1`,
      `__pibot_resolve || { echo "$p: too many levels of symbolic links" >&2; exit 1; }`,
      `__pibot_inside ${quotePosix(cwd)} "$p" || exit 6`,
      `[ -d "$p" ] && exit 4`,
      `t="$p.pibot-tmp.${randomBytes(6).toString("hex")}"`,
      // PIPE too: after a dropped connection the digest line below writes to a closed channel, and
      // dash (Debian's and Ubuntu's sh) killed by a signal it does not trap skips the EXIT trap.
      `trap 'rm -f -- "$t"' EXIT; trap 'rm -f -- "$t"; exit 1' HUP INT TERM PIPE`,
      `cat > "$t" || exit 1`,
      `__pibot_digest "$t" || exit 1`,
      `printf '%s %s\\n' "$s" "$h"`,
      `[ "$s" = ${String(expected.bytes)} ] || exit 3`,
      `[ -z "$h" ] || [ "$h" = ${expected.sha256} ] || exit 3`,
      `__pibot_mode "$p" "$t" || exit 1`,
      `mv -f -- "$t" "$p"`,
    ].join("\n");
    const result = await this.exec(id, `sh -c ${quotePosix(script)}`, {
      ...input,
      timeout: transferTimeoutSec(expected.bytes),
      ...(signal === undefined ? {} : { signal }),
    });
    const remote = parseRemoteDigest(result.stdout.toString("utf8"));
    const matches = remote !== undefined && remote.bytes === expected.bytes && (remote.sha256 === undefined || remote.sha256 === expected.sha256);
    // exit 0 with a digest that does not match is a mismatch too.
    return { result: result.exitCode === 0 && !matches ? { ...result, exitCode: 3 } : result, remote };
  }

  /**
   * Copy a local file to `remotePath` (inside `cwd`, like write) byte for byte. The file streams
   * through ssh's stdin into a temp file next to the target; the remote side checks size and
   * SHA-256 against the local file and only then moves it into place, so a dropped connection
   * or a short write never leaves a truncated file under the real name.
   */
  async upload(id: string, cwd: string, localPath: string, remotePath: string, signal?: AbortSignal): Promise<FileTransfer> {
    this.assertRemoteCwd(cwd);
    const path = remotePathInside(cwd, await this.resolvePath(id, cwd, remotePath, signal));
    const local = await fileDigest(localPath);
    const { result, remote } = await this.place(id, cwd, path, { stdinFile: localPath }, local, signal);
    if (result.exitCode === 0 && remote !== undefined) return remote;
    const stderr = result.stderr.toString("utf8");
    if (result.exitCode === 255) throw new Error(`上传中断：${mapSshError(stderr, SSH_INTERRUPTED)}。远端没有留下不完整的文件，重试即可`);
    if (result.exitCode === 3) {
      throw new Error(`上传校验不一致（本机 ${formatSize(local.bytes)}，远端收到 ${formatSize(remote?.bytes ?? 0)}），已删掉不完整的文件，重试一次`);
    }
    if (result.exitCode === 4) throw new Error(`${path} 是个目录：path 要写到文件名`);
    throw new Error(`上传失败：${mapSshError(stderr, "未知错误")}`);
  }

  /**
   * Copy a remote file to `localPath` byte for byte: size and SHA-256 first, then the bytes
   * stream from ssh's stdout into a local temp file, which is renamed into place only when it
   * matches. Reading has no directory limit, the same as the read action.
   */
  async download(id: string, cwd: string, remotePath: string, localPath: string, signal?: AbortSignal): Promise<FileTransfer> {
    this.assertRemoteCwd(cwd);
    const path = await this.resolvePath(id, cwd, remotePath, signal);
    const options = signal === undefined ? {} : { signal };
    const probe = await this.exec(id, `sh -c ${quotePosix([
      REMOTE_DIGEST,
      `p=${quotePosix(path)}`,
      `[ -e "$p" ] || exit 2`,
      `[ -f "$p" ] || exit 4`,
      `[ -r "$p" ] || exit 5`,
      `__pibot_digest "$p" || exit 1`,
      `printf '%s %s\\n' "$s" "$h"`,
    ].join("\n"))}`, options);
    const stderr = probe.stderr.toString("utf8");
    if (probe.exitCode === 255) throw new Error(`下载失败：${mapSshError(stderr)}`);
    if (probe.exitCode === 2) throw new Error(`${path} 不存在：先用 action=run 的 ls 看看对方那里叫什么`);
    if (probe.exitCode === 4) throw new Error(`${path} 不是普通文件：目录先在对方 tar 打包，再下载那个包`);
    if (probe.exitCode === 5) throw new Error(`没有权限读 ${path}`);
    const remote = parseRemoteDigest(probe.stdout.toString("utf8"));
    if (probe.exitCode !== 0 || remote === undefined) throw new Error(`下载失败：${mapSshError(stderr, "读不到文件大小")}`);
    const tmp = `${localPath}.pibot-tmp-${randomBytes(6).toString("hex")}`;
    try {
      const result = await this.exec(id, `cat -- ${quotePosix(path)}`, {
        stdoutFile: tmp,
        timeout: transferTimeoutSec(remote.bytes),
        ...options,
      });
      const failure = result.stderr.toString("utf8");
      if (result.exitCode === 255) throw new Error(`下载中断：${mapSshError(failure, SSH_INTERRUPTED)}。本机没有留下不完整的文件，重试即可`);
      if (result.exitCode !== 0) throw new Error(`下载失败：${mapSshError(failure, "未知错误")}`);
      const local = await fileDigest(tmp);
      if (local.bytes !== remote.bytes || (remote.sha256 !== undefined && local.sha256 !== remote.sha256)) {
        throw new Error(`下载校验不一致（远端 ${formatSize(remote.bytes)}，本机收到 ${formatSize(local.bytes)}）：文件可能正在被改写，已丢弃，重试一次`);
      }
      await rename(tmp, localPath);
      return remote;
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  editOperations(id: string, cwd: string, signal?: AbortSignal): EditOperations {
    const read = this.readOperations(id, cwd, signal);
    const write = this.writeOperations(id, cwd, signal);
    return {
      access: async (path) => { this.assertRemoteCwd(cwd); remotePathInside(cwd, await this.resolvePath(id, cwd, path, signal)); await read.access(path); },
      readFile: async (path) => { this.assertRemoteCwd(cwd); remotePathInside(cwd, await this.resolvePath(id, cwd, path, signal)); return read.readFile(path); },
      writeFile: async (path, content) => { this.assertRemoteCwd(cwd); await write.writeFile(path, content); },
    };
  }

  private async lookAtScreen(id: string, signal?: AbortSignal): Promise<ScreenCheck | undefined> {
    const result = await this.exec(id, SCREEN_CHECK_SCRIPT, { timeout: 10, ...(signal === undefined ? {} : { signal }) });
    if (result.exitCode !== 0) return undefined;
    const check = parseScreenCheck(result.stdout.toString("utf8"));
    if (check.os !== "Darwin") {
      if (check.os !== "") this.noDialogs.add(id);
      return undefined;
    }
    return check;
  }

  /**
   * On a Mac, a command can sit on a permission or password dialog until its timeout. Note the
   * dialogs already up (they are not this command's), then look again while it runs.
   */
  private async watchDialogs(id: string, signal?: AbortSignal): Promise<{ found: Promise<string>; stop(): void } | undefined> {
    if (this.noDialogs.has(id)) return undefined;
    const baseline = await this.lookAtScreen(id, signal).catch(() => undefined);
    if (baseline === undefined) return undefined;
    const watch = watchForDialogs(() => this.lookAtScreen(id), baseline);
    const name = this.getHost(id)?.name ?? id;
    return { found: watch.found.then((dialogs) => describeDialogs(name, dialogs)), stop: watch.stop };
  }

  /**
   * One bounded command: output and exit code, or `timedOut` after the remote process was
   * stopped (unlike exec, which only drops the local ssh and leaves the command running).
   * An abort stops the remote process too and rejects with "aborted", like bashOperations.
   * A connection that drops after the command started comes back as `interrupted`, not as an
   * error: rebooting the machine is a normal ops step.
   */
  async run(
    id: string,
    command: string,
    cwd: string,
    timeoutSec: number,
    signal?: AbortSignal,
    onData?: (data: Buffer) => void,
  ): Promise<RemoteRunResult> {
    if (signal?.aborted) throw new Error("aborted");
    const dialogs = await this.watchDialogs(id, signal);
    if (signal?.aborted) {
      dialogs?.stop();
      throw new Error("aborted");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const remote = this.spawn(id, command, cwd, (data) => {
      chunks.push(data);
      size += data.length;
      // Keep roughly the newest 1 MiB; the caller trims further.
      while (size > 1_048_576 && chunks.length > 1) size -= chunks.shift()?.length ?? 0;
      onData?.(data);
    });
    const abort = (): void => { void remote.stop(); };
    signal?.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; void remote.stop(); }, timeoutSec * 1000);
    try {
      const outcome = await Promise.race([
        remote.result.then((result) => ({ result })),
        ...(dialogs === undefined ? [] : [dialogs.found.then((dialog) => ({ dialog }))]),
      ]);
      if ("dialog" in outcome) {
        // Nobody answers the dialog from here: stop now instead of at the timeout.
        void remote.stop();
        return { output: Buffer.concat(chunks), exitCode: null, timedOut: false, dialog: outcome.dialog };
      }
      const { result } = outcome;
      if (signal?.aborted) throw new Error("aborted");
      if (result.interrupted === true) {
        return { output: Buffer.concat(chunks), exitCode: null, timedOut: false, interrupted: true };
      }
      if (!timedOut && result.connectionError !== undefined) throw new Error(result.connectionError);
      return { output: Buffer.concat(chunks), exitCode: timedOut ? null : result.exitCode, timedOut };
    } finally {
      dialogs?.stop();
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  }

  bashOperations(id: string, cwd: string): BashOperations {
    return {
      exec: async (command, commandCwd, execution) => {
        if (!posix.isAbsolute(cwd) || (commandCwd !== undefined && commandCwd !== "" && !posix.isAbsolute(commandCwd))) {
          throw new Error("请先在设置里测试这台电脑的连接");
        }
        const dialogs = await this.watchDialogs(id, execution.signal);
        if (execution.signal?.aborted) {
          dialogs?.stop();
          throw new Error("aborted");
        }
        const remote = this.spawn(id, command, commandCwd || cwd, execution.onData);
        const abort = (): void => { void remote.stop(); };
        execution.signal?.addEventListener("abort", abort, { once: true });
        let timer: NodeJS.Timeout | undefined;
        let timedOut = false;
        if (execution.timeout !== undefined) timer = setTimeout(() => { timedOut = true; void remote.stop(); }, execution.timeout * 1000);
        try {
          const outcome = await Promise.race([
            remote.result.then((result) => ({ result })),
            ...(dialogs === undefined ? [] : [dialogs.found.then((dialog) => ({ dialog }))]),
          ]);
          if ("dialog" in outcome) {
            void remote.stop();
            throw new Error(dialogStopped(outcome.dialog));
          }
          const { result } = outcome;
          if (execution.signal?.aborted) throw new Error("aborted");
          if (timer !== undefined) clearTimeout(timer);
          if (timedOut) throw new Error(`timeout:${String(execution.timeout)}`);
          if (result.interrupted === true) throw new Error(`${SSH_INTERRUPTED}（命令可能还在远端运行）`);
          if (result.connectionError !== undefined) throw new Error(result.connectionError);
          return { exitCode: result.exitCode };
        } finally {
          dialogs?.stop();
          execution.signal?.removeEventListener("abort", abort);
          if (timer !== undefined) clearTimeout(timer);
        }
      },
    };
  }

  /**
   * Looks at what the machine has (PROBE_SCRIPT) and stores it. Never throws: a machine that
   * cannot be looked at keeps working with what it had.
   */
  async probe(id: string): Promise<void> {
    const current = this.getHost(id);
    if (current === undefined) return;
    this.probed.add(`${current.user}@${current.host}:${String(current.port)}`);
    try {
      const result = await this.exec(id, `sh -c ${quotePosix(PROBE_SCRIPT)}`, { cwd: current.dir, timeout: 30 });
      const parsed = result.exitCode === 0 ? parseProbe(result.stdout.toString("utf8")) : undefined;
      if (parsed !== undefined) this.updateHost(id, { profile: parsed.profile, loginPath: parsed.loginPath ?? null });
    } catch { /* unreachable now: the next test or first use looks again */ }
  }

  /**
   * `command` with the machine's login PATH in front, so what the owner installed (Homebrew,
   * ~/.local/bin, nvm) is found the way their own terminal finds it. A machine never looked at
   * (added before profiles existed) is looked at once first. Never throws.
   */
  async withLoginPath(id: string, command: string): Promise<string> {
    let current = this.getHost(id);
    if (current === undefined) return command;
    if (current.profile === undefined && !this.probed.has(`${current.user}@${current.host}:${String(current.port)}`)) {
      await this.probe(id);
      current = this.getHost(id) ?? current;
    }
    return current.loginPath === undefined ? command : `PATH=${quotePosix(current.loginPath)}; export PATH; ${command}`;
  }

  /** The login's home directory on the host, asked once per address. */
  async homeDir(id: string, signal?: AbortSignal): Promise<string> {
    const current = this.getHost(id);
    if (current === undefined) throw new Error("找不到远程机器");
    const key = `${id}\n${current.user}@${current.host}:${String(current.port)}`;
    const known = this.homes.get(key);
    if (known !== undefined) return known;
    const result = await this.exec(id, `printf '%s' "$HOME"`, signal === undefined ? {} : { signal });
    const home = result.stdout.toString("utf8").trim();
    if (result.exitCode !== 0 || !posix.isAbsolute(home)) {
      throw new Error(mapSshError(result.stderr.toString("utf8"), "读不到远程电脑的 home 目录"));
    }
    this.homes.set(key, posix.normalize(home));
    return posix.normalize(home);
  }

  /** An absolute path on the host: `~` and `~/x` are the login's home, the rest is relative to `cwd`. */
  private async resolvePath(id: string, cwd: string, value: string, signal?: AbortSignal): Promise<string> {
    if (value === "") return cwd;
    if (value === "~" || value.startsWith("~/")) return posix.join(await this.homeDir(id, signal), value.slice(1));
    return posix.isAbsolute(value) ? posix.normalize(value) : posix.resolve(cwd, value);
  }

  private assertRemoteCwd(cwd: string): void {
    if (!posix.isAbsolute(cwd)) throw new Error("请先在设置里测试这台电脑的连接");
  }
}
