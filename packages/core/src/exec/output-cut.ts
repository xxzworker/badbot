import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { lstat, readdir, readFile, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One cut for every command output the model reads (local bash, a bound machine's bash, ssh),
 * applied in the turn itself: a big output would otherwise be re-read on every later step.
 *
 * Head and tail stay, the rest goes to disk. Head and tail alone lose what a build or test run prints in the middle (a tsc error, one FAIL
 * among passing suites), so lines from the omitted part that name a failure are kept too, with
 * their line numbers. Everything is on disk, and the note says how to read or grep the rest.
 */
export const OUTPUT_CUT_MAX_CHARS = 8_000;
const HEAD_LINES = 40;
const HEAD_CHARS = 2_000;
const TAIL_LINES = 60;
const TAIL_CHARS = 4_000;
const SIGNAL_LINES = 20;
const SIGNAL_CHARS = 1_500;
/** One very long line (minified JSON, a progress bar) must not eat a whole budget. */
const LINE_CHARS = 400;
/** Bigger spilled files are not read back; the cut then works on what the tool already holds. */
const READ_BACK_MAX_BYTES = 20 * 1024 * 1024;

const SIGNAL =
  /\b(?:FAIL(?:ED|URE)?|ERROR|[Ee]rror|[Ee]xception|[Pp]anic(?:ked)?|Traceback|[Ff]atal|Assertion(?:Error)?)\b|✗|✘|×|\bnot ok\b/;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Output files of a shell or ssh command, named as pi names its own: `<prefix>-<16 hex>.log`. */
const SPILLED_FILE = /^(?:pi-bash|pibot-out|pibot-ssh)-[0-9a-f]{16}\.log$/;

/** How long a spilled output stays readable: the older ones are only behind pruned notes. */
export const SPILLED_OUTPUT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Deletes command outputs spilled more than `maxAgeMs` ago and returns how many went. pi writes
 * its bash output to the OS temp directory and that place cannot be changed from outside, so
 * pibot's own spills go next to them and one sweep covers both; a server that runs for weeks
 * would otherwise keep every big output it ever saw. Only regular files with these names.
 */
export async function sweepSpilledOutputs(now: number, maxAgeMs = SPILLED_OUTPUT_MAX_AGE_MS, dir = tmpdir()): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!SPILLED_FILE.test(name)) continue;
    const path = join(dir, name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || now - info.mtimeMs < maxAgeMs) continue;
      await unlink(path);
      removed += 1;
    } catch {
      // Gone already, or someone else's file in a shared /tmp.
    }
  }
  return removed;
}

/** Writes the full text where the model can read it back. */
export function spillOutput(text: string, prefix = "pibot-out"): string | undefined {
  const target = join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}.log`);
  try {
    // The model reads this file next, so it may hold anything the command printed.
    writeFileSync(target, text, { encoding: "utf8", mode: 0o600 });
    return target;
  } catch {
    return undefined;
  }
}

function clip(line: string, max: number): string {
  return line.length <= max ? line : `${line.slice(0, max)}…（本行 ${String(line.length)} 字符）`;
}

/** Lines from one end, within a line and a character budget. */
function take(lines: readonly string[], maxLines: number, maxChars: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (out.length >= maxLines || used >= maxChars) break;
    const kept = clip(line, Math.min(LINE_CHARS, maxChars - used));
    out.push(kept);
    used += kept.length + 1;
  }
  return out;
}

/**
 * `text` cut to at most about OUTPUT_CUT_MAX_CHARS, or unchanged when it already fits. `path`
 * already holds the full text (pi's spill file); without one the text is spilled here.
 */
export function cutOutput(text: string, path?: string, prefix?: string): string {
  if (text.length <= OUTPUT_CUT_MAX_CHARS) return text;
  const lines = text.split("\n");
  const head = take(lines, HEAD_LINES, HEAD_CHARS);
  const rest = lines.slice(head.length);
  const tail = take([...rest].reverse(), TAIL_LINES, TAIL_CHARS).reverse();
  const middle = rest.slice(0, rest.length - tail.length);
  const full = path ?? spillOutput(text, prefix);
  const where = full === undefined ? "全文没能存下来" : `全文在 ${full}`;
  const first = head.length + 1;
  const last = head.length + middle.length;
  const parts = [...head];
  if (middle.length === 0) {
    // Few, very long lines: nothing whole was left out, only line ends.
    parts.push(`[部分行过长被截短（共 ${String(lines.length)} 行、${String(text.length)} 字符），${where}。]`);
  } else {
    parts.push(
      `[省略了第 ${String(first)}～${String(last)} 行（共 ${String(lines.length)} 行、${String(text.length)} 字符），${where}。用 read 的 offset/limit 或 grep -n 取需要的部分。]`,
    );
    const hits: string[] = [];
    let used = 0;
    let more = 0;
    middle.forEach((line, index) => {
      if (!SIGNAL.test(line)) return;
      const entry = `${String(first + index)}: ${clip(line.trim(), 160)}`;
      if (hits.length >= SIGNAL_LINES || used + entry.length > SIGNAL_CHARS) {
        more += 1;
        return;
      }
      hits.push(entry);
      used += entry.length + 1;
    });
    if (hits.length > 0) {
      parts.push(`[省略部分里提到失败或错误的行：]`, ...hits);
      if (more > 0) parts.push(`[另有 ${String(more)} 行也提到，用 grep -n 看。]`);
      parts.push("[……]");
    }
  }
  parts.push(...tail);
  return parts.join("\n");
}

/** The spilled file, cleaned like the tool output, when it is small enough to read back. */
export async function readSpilled(path: string): Promise<string | undefined> {
  try {
    if ((await stat(path)).size > READ_BACK_MAX_BYTES) return undefined;
    return (await readFile(path, "utf8")).replace(ANSI, "").replace(/\r\n?/g, "\n");
  } catch {
    return undefined;
  }
}

/**
 * pi's bash text cut the same way. pi keeps the last 2000 lines or 50KB and names the full file
 * in its note, followed by the exit status; the cut works on the whole file and keeps the status.
 */
export async function cutBashText(text: string, fullPath: string | undefined): Promise<string> {
  if (fullPath === undefined) return cutOutput(text);
  const marker = `Full output: ${fullPath}]`;
  const at = text.lastIndexOf(marker);
  const status = at === -1 ? "" : text.slice(at + marker.length).trim();
  const full = await readSpilled(fullPath);
  if (full === undefined) return cutOutput(text, fullPath);
  const whole = status === "" ? full.replace(/\n+$/, "") : `${full.replace(/\n+$/, "")}\n\n${status}`;
  return cutOutput(whole, fullPath);
}
