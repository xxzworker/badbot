import { quotePosix, remoteDirArg } from "../remote/ssh.js";

/**
 * A job on a remote machine runs detached from the SSH connection: the remote side keeps its
 * output in `~/.pibot/jobs/<id>/log` and writes the exit code to `exit` when the command ends.
 * pibot polls the new bytes over short SSH calls, so a dropped connection or a pibot restart
 * only delays the result; the exit code is read from the file, never inferred.
 * Needs only sh, nohup, kill, wc, tail and head on the remote (setsid when present).
 */

export const REMOTE_JOB_STARTED = "__PIBOT_STARTED__";
export const REMOTE_JOB_REJECTED = "__PIBOT_LAUNCH_REJECTED__";
const POLL_HEADER = "__PIBOT_POLL__";
/** Bytes fetched per poll; a bigger backlog is drained over the next polls. */
export const REMOTE_POLL_MAX_BYTES = 256 * 1024;

function jobDir(id: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error("invalid job id");
  return `"$HOME/.pibot/jobs/${id}"`;
}

/**
 * Start `command` in `cwd` detached (own session when setsid exists) and print a marker.
 * `sh -c "$1"` keeps an `exit` inside the command from skipping the exit-code write.
 * On a Mac, caffeinate holds the machine awake until the job ends: an idle Mac fell asleep under
 * an hour-long build and the job stopped with it. It watches the pid from the side, so the job's
 * own process tree is the same everywhere.
 */
export function remoteLaunchScript(id: string, cwd: string, command: string): string {
  const dir = jobDir(id);
  const runner = quotePosix(`sh -c "$1"; echo $? > "$0/exit.tmp" && mv "$0/exit.tmp" "$0/exit"`);
  const start = (prefix: string): string =>
    `${prefix}nohup sh -c ${runner} "$d" ${quotePosix(command)} > "$d/log" 2>&1 < /dev/null &`;
  return [
    `d=${dir}`,
    `mkdir -p "$d" && cd ${remoteDirArg(cwd)} || { echo ${REMOTE_JOB_REJECTED} >&2; exit 1; }`,
    `if command -v setsid >/dev/null 2>&1; then ${start("setsid ")} else ${start("")} fi`,
    `echo $! > "$d/pid"`,
    `if command -v caffeinate >/dev/null 2>&1; then nohup caffeinate -is -w "$!" > /dev/null 2>&1 < /dev/null & fi`,
    `echo ${REMOTE_JOB_STARTED}`,
  ].join("\n");
}

/** Liveness first, then the exit file: a dead runner without `exit` was killed, not finished. */
export function remotePollScript(id: string, offset: number): string {
  return [
    `d=${jobDir(id)}`,
    `a=0; p=$(cat "$d/pid" 2>/dev/null) && kill -0 "$p" 2>/dev/null && a=1`,
    `e=-; [ -f "$d/exit" ] && e=$(cat "$d/exit")`,
    `s=$(wc -c < "$d/log" 2>/dev/null | tr -d ' ')`,
    `echo "${POLL_HEADER} $a $e \${s:-0}"`,
    `tail -c +${String(Math.max(0, Math.trunc(offset)) + 1)} "$d/log" 2>/dev/null | head -c ${String(REMOTE_POLL_MAX_BYTES)}`,
  ].join("\n");
}

/**
 * Signal the runner's whole tree: the process group when setsid made one, and always the
 * descendants by parent pid (macOS has no setsid), children before parents. TERM first; a
 * second call with KILL ends what ignored it.
 */
export function remoteStopScript(id: string, signal: "TERM" | "KILL" = "TERM"): string {
  return [
    `d=${jobDir(id)}`,
    `p=$(cat "$d/pid" 2>/dev/null) || exit 0`,
    `t() { for c in $(pgrep -P "$1" 2>/dev/null); do t "$c"; done; kill -${signal} "$1" 2>/dev/null; }`,
    // `-s`: dash rejects `kill -TERM -- -pgid` as an illegal number (see SshManager.killRemote).
    `kill -s ${signal} -- "-$p" 2>/dev/null; t "$p"; true`,
  ].join("\n");
}

export function remoteCleanupScript(id: string): string {
  return `rm -rf ${jobDir(id)}`;
}

export interface RemotePoll {
  alive: boolean;
  /** present once the command ended normally */
  exitCode?: number;
  /** remote log size when polled */
  size: number;
  data: Buffer;
}

/** Undefined when the output is not a poll answer (e.g. a login banner ate it). */
export function parseRemotePoll(stdout: Buffer): RemotePoll | undefined {
  // Anything a login script printed comes before the header; skip it.
  const start = stdout.indexOf(POLL_HEADER);
  if (start < 0) return undefined;
  const newline = stdout.indexOf(0x0a, start);
  if (newline < 0) return undefined;
  const header = stdout.subarray(start, newline).toString("utf8").trim();
  const match = header.match(new RegExp(`^${POLL_HEADER} ([01]) (-|\\d+) (\\d+)$`));
  if (match === null) return undefined;
  const exit = match[2];
  return {
    alive: match[1] === "1",
    ...(exit === undefined || exit === "-" ? {} : { exitCode: Number(exit) }),
    size: Number(match[3]),
    data: stdout.subarray(newline + 1),
  };
}
