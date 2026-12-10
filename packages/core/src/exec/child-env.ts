import { homedir } from "node:os";

/** Variable names that carry credentials: provider keys, PIBOT_TOKEN, cloud secrets, passwords. */
const SECRET_ENV_NAME = /API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL/i;

/**
 * Environment for commands the bot runs. The server's own keys stay out of reach of `env`,
 * so a prompt-injected command cannot print them.
 */
export function scrubSecretEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!SECRET_ENV_NAME.test(name)) result[name] = value;
  }
  return result;
}

/**
 * pibot's own files under the data dir: secrets.json, the database, its ssh keys, backups (which hold all three),
 * pi's agent dir (auth.json), the browser profile and the transcripts. Same list as shell-tools' read guard.
 */
const DATA_DIR_ENTRY =
  "(?:secrets\\.json|pibot\\.db(?:-(?:wal|shm|journal))?|(?:ssh|backups|agent|browser-profile|sessions|archive)(?:[\\\\/]|\\b))";
/**
 * Workspaces live directly inside the data dir, so `../ssh/...` reaches pibot's keys. At least one `../`:
 * a workspace folder that happens to be called `agent/` or `archive/` is the bot's own.
 */
const RELATIVE_ESCAPE = new RegExp(`(?:^|[\\s'"=:;|&<>()])(?:\\./)*(?:\\.\\./)+${DATA_DIR_ENTRY}`);
/** `..` as a path of its own: `cd ..`, `d=..`, `../x`. */
const PARENT_DIR = /(?:^|[\s'"=:;|&<>()])\.\.(?=[/\s'";&|)]|$)/;
/** The shell expands `../secret*.json` to the real name before the command runs, so no literal name is there to match. */
const GLOB = /[*?[]/;
/** /proc/<pid>/environ holds the environment of any process, including the server's. */
const PROC_ENVIRON = /\/environ\b/;
/** The file names themselves, anywhere: `cd .. && cat secrets.json` and `find / -name secrets.json` name no data dir. */
const CREDENTIAL_FILE = /\b(?:secrets\.json|pibot\.db(?:-(?:wal|shm|journal))?)\b/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCommand(command: string): string {
  return command
    .replace(/(?:\$\{HOME\}|\$HOME)(?![A-Za-z0-9_])/g, homedir())
    .replace(/(^|[\s'"=:([{])~(?=\/|$)/g, `$1${homedir()}`)
    .replace(/\/{2,}/g, "/")
    .replace(/(^|\/)\.\//g, "$1");
}

/**
 * Commands that read pibot's credential files need the owner's approval unless approvals are off.
 * The owner's own `~/.ssh` is ordinary user data and must not trigger this card:
 * only the data dir (and /proc environments) count.
 */
export function touchesSecretFiles(command: string, dataDir?: string): boolean {
  const normalized = normalizeCommand(command);
  if (PROC_ENVIRON.test(normalized)) return true;
  if (RELATIVE_ESCAPE.test(normalized)) return true;
  if (CREDENTIAL_FILE.test(normalized)) return true;
  // A glob above the workspace may expand to any of the names above.
  if (GLOB.test(normalized) && PARENT_DIR.test(normalized)) return true;
  if (dataDir === undefined) return false;
  const plainRoot = normalizeCommand(dataDir).replace(/[\\/]+$/, "");
  if (GLOB.test(normalized) && normalized.includes(plainRoot)) return true;
  const root = escapeRegExp(plainRoot);
  return new RegExp(`${root}[\\\\/]${DATA_DIR_ENTRY}`).test(normalized);
}
