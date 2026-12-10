/**
 * pibot admin CLI — for a headless server where the browser setup page is not
 * reachable from loopback, or when the owner password is forgotten.
 *
 *   node packages/server/dist/admin.js status
 *   node packages/server/dist/admin.js set-password          (prompts twice)
 *   echo 'new password' | node packages/server/dist/admin.js set-password --stdin
 *
 * set-password creates the owner on a fresh install, otherwise replaces the
 * password and signs out every browser session (api tokens keep working).
 * Run it as the same OS user as the server, with the same PIBOT_DATA_DIR.
 */
import type { DatabaseSync } from "node:sqlite";
import * as core from "@pibot/core";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stdin, stdout, stderr } from "node:process";
import { randomUUID } from "node:crypto";
import { DEFAULT_PREFERENCES, MIN_PASSWORD_LENGTH } from "@pibot/protocol";
import { hashPassword } from "./auth.js";
import { loadConfig } from "./config.js";
import { isInstanceLockStale, readInstanceLock } from "./runtime/instance-lock.js";

interface TarDatabase {
  exec(sql: string): void;
}

/**
 * What a backup carries and a restore replaces: everything pibot keeps in the data dir except
 *   workspace/       the bots' own files, possibly huge: back up the whole volume for those
 *   jobs/            background job logs
 *   backups/         the archives themselves and the pre-migration snapshots
 *   browser-profile/ the browser tool's logins: kept across restarts, but not backed up (an archive
 *                    would carry login cookies) and left alone by a restore, so a new machine logs in again
 *   pibot.lock       the running process's lock
 *   pre-restore-*    what an earlier restore set aside
 * bots/ holds each bot's skill choice, subagents/ the background helpers' transcripts (resumable),
 * agent/ pi's own config, rooms/ group-member transcripts from before the shared session, and
 * asks.json the asks still waiting on another bot.
 */
const BACKUP_DIRECTORIES = ["sessions", "archive", "media", "ssh", "bots", "subagents", "agent", "rooms"] as const;
const BACKUP_FILES = ["pibot.db", "secrets.json", "asks.json"] as const;
const ARCHIVE_ROOTS = new Set<string>([...BACKUP_DIRECTORIES, ...BACKUP_FILES]);
/** SQLite side files of pibot.db: an old WAL left next to a restored database would be replayed into it. */
const DATABASE_SIDE_FILES = ["pibot.db-wal", "pibot.db-shm", "pibot.db-journal"] as const;
/** Single-file roots: anything below them in an archive is not ours. */
const FILE_ROOTS = new Set<string>(BACKUP_FILES);

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function copyDirectoryContents(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry);
    const destinationPath = join(destination, entry);
    const stat = lstatSync(sourcePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`备份不支持符号链接：${sourcePath}`);
    }
    if (stat.isDirectory()) {
      copyDirectoryContents(sourcePath, destinationPath);
    } else if (stat.isFile()) {
      copyFileSync(sourcePath, destinationPath);
    } else {
      throw new Error(`备份不支持特殊文件：${sourcePath}`);
    }
  }
}

function copyIfDirectoryExists(source: string, destination: string): void {
  if (!existsSync(source)) return;
  const stat = lstatSync(source);
  if (!stat.isDirectory()) throw new Error(`预期目录但得到其他文件：${source}`);
  copyDirectoryContents(source, destination);
}

function copyIfFileExists(source: string, destination: string): void {
  if (!existsSync(source)) return;
  const stat = lstatSync(source);
  if (!stat.isFile()) throw new Error(`预期普通文件但得到其他文件：${source}`);
  copyFileSync(source, destination);
}

function runTar(args: string[], encoding?: "utf8"): string | Buffer {
  try {
    return execFileSync("tar", args, encoding === undefined ? undefined : { encoding });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`需要可用的 tar 命令来创建或恢复备份：${message}`, { cause: error });
  }
}

function archiveEntryName(rawName: string): string {
  let name = rawName.trim();
  while (name.startsWith("./")) name = name.slice(2);
  while (name.endsWith("/") && name.length > 0) name = name.slice(0, -1);
  return name;
}

function assertSafeArchiveListing(listing: string): void {
  for (const rawName of listing.split(/\r?\n/)) {
    if (rawName === "") continue;
    const name = archiveEntryName(rawName);
    const parts = name.split("/");
    const root = parts[0];
    if (
      name.startsWith("/") ||
      parts.includes("..") ||
      root === undefined ||
      !ARCHIVE_ROOTS.has(root) ||
      (FILE_ROOTS.has(root) && parts.length !== 1)
    ) {
      throw new Error(`备份包含不允许恢复的路径：${rawName}`);
    }
  }
}

function restoreStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * Move what a restore is about to replace out of the way, into one folder inside the data dir.
 * Nothing is deleted: a wrong archive, or a restore that stops half way, can be undone from it.
 */
function setAsideReplaced(dataDir: string): string | undefined {
  const present = [...ARCHIVE_ROOTS, ...DATABASE_SIDE_FILES].filter((name) => existsSync(join(dataDir, name)));
  if (present.length === 0) return undefined;
  const folder = join(dataDir, `pre-restore-${restoreStamp()}`);
  mkdirSync(folder, { mode: 0o700 });
  for (const name of present) renameSync(join(dataDir, name), join(folder, name));
  return folder;
}

/**
 * Creates a tar.gz snapshot while a server can keep the SQLite database open.
 * SQLite's online backup API is not exposed by the Node 22 node:sqlite build we
 * support, so VACUUM INTO creates a transactionally consistent database copy.
 */
export function backupDataDir(dataDir: string, archivePath: string, db: TarDatabase): void {
  const absoluteDataDir = resolve(dataDir);
  const absoluteArchivePath = resolve(archivePath);
  const stagingDir = mkdtempSync(join(tmpdir(), `pibot-backup-${randomUUID()}-`));
  try {
    db.exec(`VACUUM INTO ${sqlString(join(stagingDir, "pibot.db"))}`);
    for (const directory of BACKUP_DIRECTORIES) {
      mkdirSync(join(stagingDir, directory), { recursive: true });
      copyIfDirectoryExists(join(absoluteDataDir, directory), join(stagingDir, directory));
    }
    for (const file of BACKUP_FILES) {
      if (file === "pibot.db") continue;
      copyIfFileExists(join(absoluteDataDir, file), join(stagingDir, file));
    }
    if (existsSync(join(stagingDir, "secrets.json"))) {
      chmodSync(join(stagingDir, "secrets.json"), 0o600);
    }
    const archiveEntries: string[] = [
      ...BACKUP_DIRECTORIES,
      ...BACKUP_FILES.filter((file) => existsSync(join(stagingDir, file))),
    ];
    // The archive contains API and SSH keys. Restrict it before tar writes any credentials,
    // including when an existing archive had more permissive permissions.
    writeFileSync(absoluteArchivePath, "", { mode: 0o600 });
    chmodSync(absoluteArchivePath, 0o600);
    runTar(["-czf", absoluteArchivePath, "-C", stagingDir, ...archiveEntries]);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * Restores a validated tar.gz snapshot into an empty (or explicitly forced) data directory.
 *
 * Only what a backup carries is replaced; the workspace, job logs and earlier backups stay. The
 * replaced database, sessions, keys and the rest are moved into `pre-restore-<time>/` rather than
 * deleted, and its path is returned (undefined when there was nothing to replace).
 */
export function restoreDataDir(dataDir: string, archivePath: string, force: boolean): { setAside: string | undefined } {
  const absoluteDataDir = resolve(dataDir);
  const absoluteArchivePath = resolve(archivePath);
  if (!existsSync(absoluteArchivePath) || !statSync(absoluteArchivePath).isFile()) {
    throw new Error(`备份文件不存在：${archivePath}`);
  }
  mkdirSync(absoluteDataDir, { recursive: true });
  if (readdirSync(absoluteDataDir).length > 0 && !force) {
    throw new Error("数据目录不为空；如确认覆盖现有数据，请使用 restore <file.tgz> --force");
  }

  const listing = runTar(["-tzf", absoluteArchivePath], "utf8");
  assertSafeArchiveListing(String(listing));
  const stagingDir = mkdtempSync(join(tmpdir(), `pibot-restore-${randomUUID()}-`));
  let setAside: string | undefined;
  try {
    runTar(["-xzf", absoluteArchivePath, "-C", stagingDir]);
    setAside = setAsideReplaced(absoluteDataDir);
    copyDirectoryContents(stagingDir, absoluteDataDir);
    const restoredSecrets = join(absoluteDataDir, "secrets.json");
    if (existsSync(restoredSecrets)) chmodSync(restoredSecrets, 0o600);
  } catch (error) {
    if (setAside === undefined) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`恢复中途失败：${message}。原有数据在 ${setAside}，可以移回数据目录`, { cause: error });
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
  return { setAside };
}

async function serverIsRunning(config: { host: string; port: number }): Promise<boolean> {
  const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const url = host.includes(":") ? `http://[${host}]:${config.port}/healthz` : `http://${host}:${config.port}/healthz`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(500) });
    return response.ok;
  } catch {
    return false;
  }
}

interface HealthCounters {
  liveSessions: number;
  inboxQueuedRows: number;
  evictionsSinceBoot: number;
}

async function readHealthCounters(config: { host: string; port: number }): Promise<HealthCounters | undefined> {
  const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  const url = host.includes(":") ? `http://[${host}]:${config.port}/healthz` : `http://${host}:${config.port}/healthz`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(500) });
    if (!response.ok) return undefined;
    const raw: unknown = await response.json();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    const liveSessions = record["liveSessions"];
    const inboxQueuedRows = record["inboxQueuedRows"];
    const evictionsSinceBoot = record["evictionsSinceBoot"];
    if (
      typeof liveSessions !== "number" ||
      typeof inboxQueuedRows !== "number" ||
      typeof evictionsSinceBoot !== "number"
    ) {
      return undefined;
    }
    return { liveSessions, inboxQueuedRows, evictionsSinceBoot };
  } catch {
    return undefined;
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

/** Prompt without echoing the typed characters. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) {
      reject(new Error("stdin is not a terminal; use --stdin"));
      return;
    }
    stdout.write(question);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (key: string): void => {
      for (const ch of key) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          stdout.write("\n");
          reject(new Error("cancelled"));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    const cleanup = (): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.on("data", onData);
  });
}

async function readNewPassword(fromStdin: boolean): Promise<string> {
  if (fromStdin) return readAllStdin();
  const first = await promptHidden("新密码：");
  const second = await promptHidden("再输入一次：");
  if (first !== second) throw new Error("两次输入的密码不一致");
  return first;
}

/**
 * A file named on the command line, resolved where the user typed it: `pnpm admin` runs this
 * script from packages/server, and pnpm keeps the caller's directory in INIT_CWD.
 */
export function commandLinePath(arg: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env["INIT_CWD"] ?? process.cwd(), arg);
}

export async function runAdmin(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const config = loadConfig();
  if (command === undefined || command === "help" || command === "--help") {
    stdout.write(
      [
        "pibot admin",
        "  status                     数据目录、是否已设置密码、登录设备数、bot 列表",
        "  set-password [--stdin]     首次设置或重置主人密码（会登出所有浏览器）",
        "  disable-2fa                关闭主人账号的两步验证",
        "  backup <file.tgz>          在线创建数据库、会话、归档、媒体、密钥和 bot 状态快照（不含工作区和任务日志）",
        "  restore <file.tgz> [--force]  服务停止后恢复快照；被替换的数据移到 pre-restore-*，工作区不动",
        `数据目录：${config.dataDir}（由 PIBOT_DATA_DIR 决定）`,
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (command === "restore") {
    const force = rest.includes("--force");
    const archiveArgs = rest.filter((arg) => arg !== "--force");
    const archiveArg = archiveArgs[0];
    if (archiveArg === undefined || archiveArgs.length !== 1) {
      stderr.write("用法：restore <file.tgz> [--force]\n");
      return 1;
    }
    const lock = readInstanceLock(config.dataDir);
    if (lock !== undefined && !isInstanceLockStale(lock)) {
      stderr.write(`拒绝恢复：数据目录仍被服务占用（pid ${lock.pid}，地址 ${lock.url === "" ? "未知" : lock.url}），请先停止 BadBot。\n`);
      return 1;
    }
    if (await serverIsRunning(config)) {
      stderr.write("拒绝恢复：检测到服务仍在运行，请先停止 BadBot。\n");
      return 1;
    }
    const archivePath = commandLinePath(archiveArg);
    const { setAside } = restoreDataDir(config.dataDir, archivePath, force);
    stdout.write(`已恢复备份：${archivePath}\n数据目录：${config.dataDir}\n`);
    if (setAside !== undefined) {
      stdout.write(`被替换的原有数据已移到：${setAside}\n确认恢复无误后可以删除它（里面有旧的密钥，删除前不要外传）。\n`);
    }
    return 0;
  }

  const db = core.openDb(core.databasePath(config.dataDir));
  try {
    // Same guarantee as server startup: never migrate an existing database
    // without a snapshot next to it.
    const backup = core.backupBeforeMigrations(db, { dataDir: config.dataDir });
    if (backup.status === "created" && backup.path !== undefined) {
      stdout.write(`迁移前已备份：${backup.path}\n`);
    }
    core.migrate(db);
    const owner = new core.OwnerRepo(db);
    const sessions = new core.AuthSessionsRepo(db);
    const bots = new core.BotsRepo(db);

    if (command === "status") {
      const current = owner.get();
      const health = await readHealthCounters(config);
      stdout.write(
        [
          `数据目录：${config.dataDir}`,
          `主人密码：${current === undefined ? "未设置（运行 set-password 或在服务器本机打开网页）" : `已设置（${current.displayName}）`}`,
          `两步验证：${current === undefined || current.totpSecret === null ? "未开启" : "已开启"}`,
          `已登录设备：${sessions.listLive(Date.now()).length}`,
          `bot：${bots.list().map((bot) => `${bot.id}(${bot.name})`).join(", ") || "无（首次启动服务时创建）"}`,
          `健康计数：liveSessions=${health?.liveSessions ?? "服务未运行"}，inboxQueuedRows=${health?.inboxQueuedRows ?? "服务未运行"}，evictionsSinceBoot=${health?.evictionsSinceBoot ?? "服务未运行"}`,
          "",
        ].join("\n"),
      );
      return 0;
    }

    if (command === "set-password") {
      const password = await readNewPassword(rest.includes("--stdin"));
      const minPasswordLength = config.minPasswordLength ?? MIN_PASSWORD_LENGTH;
      if (password.length < minPasswordLength) {
        stderr.write(`密码至少 ${minPasswordLength} 个字符\n`);
        return 1;
      }
      const passwordHash = await hashPassword(password);
      if (owner.get() === undefined) {
        owner.create({
          passwordHash,
          displayName: "主人",
          preferencesJson: JSON.stringify(DEFAULT_PREFERENCES),
        });
        stdout.write("已创建主人账号，现在可以在浏览器里登录。\n");
      } else {
        owner.setPasswordHash(passwordHash);
        const revoked = sessions.deleteOthers("");
        stdout.write(`密码已更新，已登出 ${revoked} 个浏览器会话。\n`);
      }
      return 0;
    }

    if (command === "disable-2fa") {
      const current = owner.get();
      if (current === undefined) {
        stderr.write("尚未设置主人账号\n");
        return 1;
      }
      if (current.totpSecret === null) {
        stdout.write("两步验证尚未开启。\n");
        return 0;
      }
      owner.setTotp(null, null);
      stdout.write("已关闭两步验证，现在可以用密码登录。\n");
      return 0;
    }

    if (command === "backup") {
      const archiveArg = rest[0];
      if (archiveArg === undefined || rest.length !== 1) {
        stderr.write("用法：backup <file.tgz>\n");
        return 1;
      }
      const archivePath = commandLinePath(archiveArg);
      backupDataDir(config.dataDir, archivePath, db);
      stdout.write(`已创建备份：${archivePath}\n数据目录：${config.dataDir}\n`);
      return 0;
    }

    stderr.write(`未知命令：${command}（运行 help 查看用法）\n`);
    return 1;
  } finally {
    db.close();
  }
}

const isEntry = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  runAdmin(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
