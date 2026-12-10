import { constants, existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { access as fsAccess, mkdir as fsMkdir, readFile as fsReadFile, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  defineTool,
  createBashToolDefinition,
  createEditToolDefinition,
  createLocalBashOperations,
  createReadToolDefinition,
  createWriteToolDefinition,
  detectSupportedImageMimeTypeFromFile,
  type BashOperations,
  type EditOperations,
  type ToolDefinition,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ApprovalGate } from "./gate.js";
import { HAND_OFF_LIMIT_MS, runHandingOff, type BackgroundStarter, type ForegroundHandOff } from "../jobs/tools.js";
import { textToolResult } from "../tools/result.js";
import type { SshManager } from "../remote/ssh.js";
import { scrubSecretEnv } from "./child-env.js";
import { cutBashText, OUTPUT_CUT_MAX_CHARS } from "./output-cut.js";
import { spilledPathOf } from "../context-pruning.js";
import { throwIfAborted } from "../abort.js";
import { redactSecrets, SecretOutputRedactor } from "../remote/output.js";

export interface ShellToolOptions {
  botId: string;
  cwd: string;
  approvalGate?: ApprovalGate;
  /** pibot's data dir: its secrets.json, database and ssh keys are not readable by the bot */
  dataDir?: string;
  machine?: { id: string; name: string; dir: string; ssh: SshManager };
  /** With a machine: files under these server dirs (skills) are read here, not over SSH. */
  localReadDirs?: readonly string[];
  /** Enables bash `background: true` (a bot's own session; helpers run in the foreground only). */
  startBackground?: BackgroundStarter;
  /** Moves a long foreground command to the background when the owner writes (a bot's own session). */
  handOff?: ForegroundHandOff;
}

/** Quoted text cannot background a command or make it wait. */
function unquoted(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

/** Follow command prefixes only; detachment words in a program's arguments are harmless. */
function hasDetachedCommand(command: string): boolean {
  const wrappers = new Set(["sudo", "env", "nice", "timeout", "time", "command", "exec"]);
  const valueOptions: Record<string, readonly string[]> = {
    sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "-T", "-R", "-D"],
    env: ["-u", "--unset", "-C", "--chdir"],
    nice: ["-n", "--adjustment"],
    timeout: ["-k", "--kill-after", "-s", "--signal"],
    time: ["-f", "--format", "-o", "--output"],
  };
  return command.split(/[;&|\n(]/).some((segment) => {
    // Keep quoted arguments as words so `sudo -u 'root'` still consumes one operand.
    const words = segment.trim().split(/\s+/);
    let index = 0;
    while (index < words.length) {
      const word = words[index] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index += 1; continue; }
      const name = posix.basename(word);
      if (["nohup", "setsid", "disown"].includes(name)) return true;
      if (!wrappers.has(name)) return false;
      index += 1;
      while (words[index]?.startsWith("-")) {
        const option = words[index] ?? "";
        index += 1;
        if (option === "--") break;
        if (valueOptions[name]?.includes(option)) index += 1;
      }
      if (name === "timeout") index += 1; // duration precedes the wrapped command
    }
    return false;
  });
}

/**
 * Work hidden behind `&` or `nohup`: pibot never sees the process, so it cannot wake the bot when
 * the work ends, and there is no way to fix that from the outside. A waiting command is different —
 * it is simply slower than the default timeout, so it gets a longer one instead of being refused.
 */
export function foregroundProblem(command: string): string | undefined {
  const plain = unquoted(command);
  if (/(?<![&>|<])&(?![&>])(?=\s|$)/.test(plain) || hasDetachedCommand(plain)) {
    return "不要用 &、nohup 把命令放到后台：BadBot 看不到这样的进程，结束了也叫不醒你。改用 background: true。";
  }
  return undefined;
}

/**
 * Longest `sleep` in the command, in seconds, when it is long enough to outlast the default
 * timeout. The foreground timeout is stretched to cover it: waiting for a recording or a build to
 * finish is a normal thing to do, not a reason to refuse the command.
 */
export function sleepSecondsInCommand(command: string): number | undefined {
  const plain = unquoted(command);
  let longest: number | undefined;
  for (const match of plain.matchAll(/(?:^|[;&|\n(]\s*)sleep\s+(\d+(?:\.\d+)?)([smhd]?)/g)) {
    const unit = match[2] === "m" ? 60 : match[2] === "h" ? 3600 : match[2] === "d" ? 86_400 : 1;
    const seconds = Number(match[1]) * unit;
    if (seconds >= 10 && (longest === undefined || seconds > longest)) longest = seconds;
  }
  return longest;
}

/**
 * Shared with the ssh tool. A loop that never ends and keeps printing gets neither the end note nor
 * the quiet note, so a watching loop must end on its own; the timestamp line keeps the job bar live.
 */
export const WAIT_LOOP_DESCRIPTION =
  "等待或盯进度的循环要会自己结束，只有退出才会叫醒你：有变化就退出，再设个最长时限，到点也退出；别写 while true，它不结束又一直有输出，结束和久无输出都叫不醒你。每轮打一行带时间戳的状态，不然看着像卡死。";

const BACKGROUND_DESCRIPTION = [
  "超过两分钟的活（编程助手、构建、部署、长脚本）或要等某个条件时，设 background: true：立刻返回，结束时自动叫醒你并带上输出和退出码，不用盯也不用查。",
  "等条件用满足就退出的命令，如 `until curl -sf localhost:3000 >/dev/null; do sleep 2; done`。",
  "不要用 & 或 nohup，也不要 sleep 干等。",
  "后台命令别用 `| tail`、`| grep` 收尾（管道要等命令结束才吐字，日志会一直空着），让它直接输出，结果另读日志；",
  WAIT_LOOP_DESCRIPTION,
].join("");

/** Shared with the ssh tool, so both say the same thing about the status-line title. */
export const TITLE_DESCRIPTION = "一小句人话说明这一步，显示在聊天里（如「测试全绿」）；不写命令，不用动词开头，不加句号。";
export const TITLE_DESCRIPTION_WITH_JOB = `${TITLE_DESCRIPTION}放到后台时必填，作任务栏标题。`;

/** A background job's title is all the owner sees of it; a raw command there tells them nothing. */
export const BACKGROUND_TITLE_REQUIRED = "放到后台时必须写 title：一小句人话说明在做什么（如「全量测试」），会显示在任务栏；不要写命令。";

/** How to pick the right tool for files, and how to keep command output small. */
const SHELL_ROUTING_DESCRIPTION = [
  "读文件用 read，改文件用 edit 或 write，搜内容用 rg；cat、head、tail、sed 不当读写工具，也别拿来截断输出（超长的会存到临时文件，再读它）。",
  "互相独立的命令分几次调用同时跑，有依赖的用 && 接。",
].join("");

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

/** pi's bash output cut to head, failure lines and tail in the turn itself (exec/output-cut.ts). */
async function runCut(run: () => Promise<ToolResult>): Promise<ToolResult> {
  let result: ToolResult;
  try {
    result = await run();
  } catch (error) {
    // A timeout or abort carries the output in its message.
    if (error instanceof Error && error.message.length > OUTPUT_CUT_MAX_CHARS) {
      throw new Error(await cutBashText(error.message, spilledPathOf(error.message, undefined)));
    }
    throw error;
  }
  const [only, ...others] = result.content;
  if (only === undefined || only.type !== "text" || others.length > 0) return result;
  const fullPath = spilledPathOf(only.text, result.details);
  if (fullPath === undefined && only.text.length <= OUTPUT_CUT_MAX_CHARS) return result;
  const text = await cutBashText(only.text, fullPath);
  return text === only.text ? result : { ...result, content: [{ type: "text", text }] };
}

/** pi describes its own tail-only truncation; the cut here keeps more than that. */
export function bashDescription(piDescription: string): string {
  return piDescription.replace(
    /Output is truncated to [^.]*\.[^.]*temp file\./,
    `Long output keeps its first and last lines and any lines naming a failure, about ${String(OUTPUT_CUT_MAX_CHARS)} characters; the full output is saved to a temp file.`,
  );
}

/** pi's bash plus an optional title, and Claude Code's run_in_background when a starter is given. */
function withBackground(
  bash: ToolDefinition,
  start: BackgroundStarter | undefined,
  handOff: ForegroundHandOff | undefined,
  machine?: string,
  approve?: (command: string, signal?: AbortSignal) => Promise<void>,
): ToolDefinition {
  const includeBackground = start !== undefined;
  return defineTool({
    name: bash.name,
    label: bash.label,
    ...(bash.promptGuidelines === undefined ? {} : { promptGuidelines: bash.promptGuidelines }),
    description: includeBackground
      ? `${bashDescription(bash.description)}\n${SHELL_ROUTING_DESCRIPTION}\n${BACKGROUND_DESCRIPTION}`
      : `${bashDescription(bash.description)}\n${SHELL_ROUTING_DESCRIPTION}`,
    parameters: Type.Object({
      command: Type.String({ description: "要执行的命令" }),
      timeout: Type.Optional(
        Type.Number({ description: "前台允许跑多少秒，超时会被停掉；要跑更久就设 background: true" }),
      ),
      ...(includeBackground
        ? { background: Type.Optional(Type.Boolean({ description: "放到后台，结束时自动叫醒你" })) }
        : {}),
      title: Type.Optional(
        Type.String({ description: includeBackground ? TITLE_DESCRIPTION_WITH_JOB : TITLE_DESCRIPTION }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      throwIfAborted(signal);
      const command = params.command.trim();
      if (includeBackground && start !== undefined && params.background === true) {
        if (command === "") throw new Error("命令不能为空");
        const title = params.title?.trim() ?? "";
        if (title === "") throw new Error(BACKGROUND_TITLE_REQUIRED);
        return textToolResult(await start({ command, title }));
      }
      const problem = foregroundProblem(command);
      if (problem !== undefined) {
        throw new Error(includeBackground ? problem : "子助手不能用 &、nohup 把命令放到后台。需要后台运行时，请交给主助手用 background: true 启动，以便跟踪和停止任务。");
      }
      if (approve !== undefined) await approve(params.command, signal);
      if (includeBackground) {
        // An explicit timeout wins. Without one, a command that can move to the background gets the
        // 10-minute limit and moves at 2 minutes; otherwise a command that waits gets room to finish.
        const autoHandOff = params.timeout === undefined && handOff !== undefined;
        const waited = sleepSecondsInCommand(command);
        const timeout = params.timeout ?? (autoHandOff ? 600 : waited === undefined ? undefined : Math.min(waited + 60, 600));
        const foreground = timeout === undefined ? { command: params.command } : { command: params.command, timeout };
        const title = params.title?.trim() || (command.split("\n")[0] ?? "").slice(0, 40);
        const call = { title, command, ...(machine === undefined ? {} : { machine }) };
        return runHandingOff(
          handOff,
          call,
          signal,
          onUpdate,
          (callSignal, callUpdate) => runCut(() => bash.execute(toolCallId, foreground, callSignal, callUpdate, ctx)),
          autoHandOff ? HAND_OFF_LIMIT_MS : undefined,
        );
      }
      const timeout = params.timeout;
      const foreground = timeout === undefined ? { command: params.command } : { command: params.command, timeout };
      return runCut(() => bash.execute(toolCallId, foreground, signal, onUpdate, ctx));
    },
  }) as unknown as ToolDefinition;
}

/**
 * Resolve symlinks on the nearest existing ancestor.
 * If targetPath or an ancestor is a symlink, follows it.
 * If targetPath does not exist, climbs up to the nearest existing ancestor,
 * resolves symlinks on it, and re-appends the uncreated tail.
 */
export function resolveNearestExistingAncestor(targetPath: string, maxDepth = 40): string {
  if (maxDepth <= 0) {
    throw new Error("Too many symbolic links");
  }
  let cur = resolve(targetPath);
  const tailParts: string[] = [];

  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(cur);
        const resolvedLink = resolve(dirname(cur), linkTarget);
        return resolveNearestExistingAncestor(join(resolvedLink, ...tailParts), maxDepth - 1);
      }
      const realCur = realpathSync(cur);
      return resolve(realCur, ...tailParts);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(cur);
        if (parent === cur) {
          return cur;
        }
        tailParts.unshift(basename(cur));
        cur = parent;
        continue;
      }
      throw err;
    }
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel === "") return true;
  // "..notes" is a file name, only ".." and "../x" leave the directory.
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function assertInsideWorkspace(targetPath: string, workspace: string, cwd?: string): void {
  const baseCwd = cwd ?? workspace;
  const absTarget = resolve(baseCwd, targetPath);
  const realWorkspace = existsSync(workspace) ? realpathSync(workspace) : resolve(workspace);
  const resolvedTarget = resolveNearestExistingAncestor(absTarget);
  if (!isInside(realWorkspace, resolvedTarget)) {
    throw new Error(`只能修改工作区内的文件（${workspace}）。`);
  }
}

/**
 * Data-dir entries a bot never reads: secrets.json, the database, ssh keys, backups, pi's agent dir
 * (auth.json holds the provider keys), the browser profile (login cookies) and the chat transcripts.
 * Job logs stay readable: check_job hands the model their path.
 */
const PRIVATE_DATA_ENTRIES = new Set(["secrets.json", "ssh", "backups", "agent", "browser-profile", "sessions", "archive"]);

export function isPibotSecretPath(targetPath: string, dataDir: string): boolean {
  const root = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  const target = resolveNearestExistingAncestor(resolve(targetPath));
  if (!isInside(root, target)) return false;
  const first = relative(root, target).split(/[\\/]/)[0] ?? "";
  return PRIVATE_DATA_ENTRIES.has(first) || first.startsWith("pibot.db");
}

function extractPath(params: unknown): string | undefined {
  if (typeof params === "object" && params !== null && "path" in params) {
    const p = (params as { path: unknown }).path;
    if (typeof p === "string") return p;
  }
  return undefined;
}

/** pi expands `~` to this server's home; on a bound machine it means the machine's. */
async function withRemoteHome<T>(params: T, home: () => Promise<string>): Promise<T> {
  const path = extractPath(params);
  if (path === undefined || (path !== "~" && !path.startsWith("~/"))) return params;
  return Object.assign({}, params, { path: posix.join(await home(), path.slice(1)) });
}

/**
 * Pi owns the workspace implementation. This seam adds:
 * 1. pibot approval policy around pi's BashOperations.
 * 2. workspace write boundary checks on write and edit tools.
 * read stays unrestricted. ls/grep/find are not registered: bash covers them and their schemas
 * cost ~600 tokens on every request (pi's own default loadout is read/bash/edit/write too).
 */
export function createShellToolDefinitions(options: ShellToolOptions): ToolDefinition[] {
  if (options.machine !== undefined) {
    const { machine } = options;
    const isLocal = (path: string): boolean =>
      (options.localReadDirs ?? []).some((dir) => {
        const rel = relative(dir, path);
        return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      });
    // pi's operations take no signal, so each call gets its own set bound to the turn's: a stop
    // drops the ssh at once instead of waiting out the transfer.
    const remoteReadFor = (signal?: AbortSignal) => {
      const sshRead = machine.ssh.readOperations(machine.id, machine.dir, signal);
      return createReadToolDefinition(machine.dir, {
        operations: {
          readFile: async (path) => {
            const bytes = await (isLocal(path) ? fsReadFile(path) : sshRead.readFile(path));
            const text = bytes.toString("utf8");
            const safe = redactSecrets(text);
            return safe === text ? bytes : Buffer.from(safe);
          },
          access: (path) => (isLocal(path) ? fsAccess(path, constants.R_OK) : sshRead.access(path)),
          detectImageMimeType: async (path) =>
            isLocal(path) ? detectSupportedImageMimeTypeFromFile(path) : sshRead.detectImageMimeType?.(path),
        },
      });
    };
    const remoteWriteFor = (signal?: AbortSignal) =>
      createWriteToolDefinition(machine.dir, { operations: machine.ssh.writeOperations(machine.id, machine.dir, signal) });
    const remoteEditFor = (signal?: AbortSignal) =>
      createEditToolDefinition(machine.dir, { operations: machine.ssh.editOperations(machine.id, machine.dir, signal) });
    const home = (signal?: AbortSignal) => (): Promise<string> => machine.ssh.homeDir(machine.id, signal);
    const remoteReadBase = remoteReadFor();
    const remoteWriteBase = remoteWriteFor();
    const remoteEditBase = remoteEditFor();
    const remoteRead: typeof remoteReadBase = {
      ...remoteReadBase,
      execute: async (toolCallId, params, signal, onUpdate, ctx) =>
        remoteReadFor(signal).execute(toolCallId, await withRemoteHome(params, home(signal)), signal, onUpdate, ctx),
    };
    const remoteWrite: typeof remoteWriteBase = {
      ...remoteWriteBase,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const filePath = extractPath(params);
        if (filePath !== undefined) {
          await options.approvalGate?.ensure(options.botId, `write ${filePath}`, `在 ${machine.name} 上写入文件`, signal);
        }
        return remoteWriteFor(signal).execute(toolCallId, await withRemoteHome(params, home(signal)), signal, onUpdate, ctx);
      },
    };
    const remoteEdit: typeof remoteEditBase = {
      ...remoteEditBase,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const filePath = extractPath(params);
        if (filePath !== undefined) {
          await options.approvalGate?.ensure(options.botId, `edit ${filePath}`, `在 ${machine.name} 上修改文件`, signal);
        }
        return remoteEditFor(signal).execute(toolCallId, await withRemoteHome(params, home(signal)), signal, onUpdate, ctx);
      },
    };
    const remoteOperations = machine.ssh.bashOperations(machine.id, machine.dir);
    const operations: BashOperations = {
      exec: async (command, cwd, execution) => {
        const timeout = execution.timeout === undefined ? 120 : Math.min(execution.timeout, 600);
        const redactor = new SecretOutputRedactor();
        const emit = (text: string): void => { if (text !== "") execution.onData(Buffer.from(text)); };
        try {
          return await remoteOperations.exec(command, cwd, {
            ...execution, timeout, onData: (chunk) => emit(redactor.write(chunk)),
          });
        } catch (error) {
          if (error instanceof Error) throw new Error(redactSecrets(error.message));
          if (typeof error === "string") throw new Error(redactSecrets(error));
          throw error;
        } finally {
          emit(redactor.end());
        }
      },
    };
    const approve = options.approvalGate === undefined
      ? undefined
      : (command: string, signal?: AbortSignal): Promise<void> =>
          options.approvalGate!.ensure(options.botId, command, `在 ${machine.name} 上运行`, signal);
    return [
      remoteRead,
      remoteWrite,
      remoteEdit,
      withBackground(
        createBashToolDefinition(machine.dir, { operations, exposeSessionEnvironment: false }) as unknown as ToolDefinition,
        options.startBackground,
        options.handOff,
        machine.name,
        approve,
      ),
    ] as unknown as ToolDefinition[];
  }
  const { dataDir } = options;
  const guardSecret = (path: string): void => {
    const resolved = resolveNearestExistingAncestor(path);
    const processEnvironment = /^\/proc\/(?:\d+|self|thread-self)(?:\/task\/\d+)?\/environ$/.test(resolved);
    if (processEnvironment || (dataDir !== undefined && isPibotSecretPath(path, dataDir))) {
      throw new Error("这是 BadBot 的私密文件，不能读取。");
    }
  };
  const local = createLocalBashOperations();
  const operations: BashOperations = {
    exec: async (command, cwd, execution) => {
      const timeout = execution.timeout === undefined ? 120 : Math.min(execution.timeout, 600);
      return local.exec(command, cwd, { ...execution, timeout });
    },
  };
  const approve = options.approvalGate === undefined
    ? undefined
    : (command: string, signal?: AbortSignal): Promise<void> =>
        options.approvalGate!.ensure(options.botId, command, undefined, signal);

  const writeOperations: WriteOperations = {
    mkdir: async (dir: string) => {
      assertInsideWorkspace(dir, options.cwd);
      await fsMkdir(dir, { recursive: true });
    },
    writeFile: async (absolutePath: string, content: string) => {
      assertInsideWorkspace(absolutePath, options.cwd);
      await fsWriteFile(absolutePath, content, "utf-8");
    },
  };

  const editOperations: EditOperations = {
    access: async (absolutePath: string) => {
      assertInsideWorkspace(absolutePath, options.cwd);
      await fsAccess(absolutePath, constants.R_OK | constants.W_OK);
    },
    readFile: async (absolutePath: string) => {
      assertInsideWorkspace(absolutePath, options.cwd);
      return fsReadFile(absolutePath);
    },
    writeFile: async (absolutePath: string, content: string) => {
      assertInsideWorkspace(absolutePath, options.cwd);
      await fsWriteFile(absolutePath, content, "utf-8");
    },
  };

  const baseWrite = createWriteToolDefinition(options.cwd, { operations: writeOperations });
  const writeTool: typeof baseWrite = {
    ...baseWrite,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const filePath = extractPath(params);
      if (filePath !== undefined) {
        assertInsideWorkspace(filePath, options.cwd, ctx?.cwd || options.cwd);
        await options.approvalGate?.ensure(options.botId, `write ${filePath}`, "写入文件需要确认", signal);
      }
      return baseWrite.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };

  const baseEdit = createEditToolDefinition(options.cwd, { operations: editOperations });
  const editTool: typeof baseEdit = {
    ...baseEdit,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const filePath = extractPath(params);
      if (filePath !== undefined) {
        assertInsideWorkspace(filePath, options.cwd, ctx?.cwd || options.cwd);
        await options.approvalGate?.ensure(options.botId, `edit ${filePath}`, "修改文件需要确认", signal);
      }
      return baseEdit.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };

  const readTool = createReadToolDefinition(options.cwd, {
    operations: {
      readFile: async (absolutePath: string) => {
        guardSecret(absolutePath);
        return fsReadFile(absolutePath);
      },
      access: async (absolutePath: string) => {
        guardSecret(absolutePath);
        // Pi cancels its wait, but an fs.readFile blocked opening a FIFO remains alive.
        if (!(await fsStat(absolutePath)).isFile()) throw new Error("只能读取普通文件，不能读取目录、管道或设备。");
        await fsAccess(absolutePath, constants.R_OK);
      },
      detectImageMimeType: detectSupportedImageMimeTypeFromFile,
    },
  });

  return [
    readTool,
    writeTool,
    editTool,
    withBackground(
      createBashToolDefinition(options.cwd, {
        operations,
        // PI_SESSION_FILE etc. point into pibot's data dir; a bot has no use for them (nor for pi's hint about them).
        exposeSessionEnvironment: false,
        spawnHook: (context) => ({ ...context, env: scrubSecretEnv(context.env) }),
      }) as unknown as ToolDefinition,
      options.startBackground,
      options.handOff,
      undefined,
      approve,
    ),
  ] as unknown as ToolDefinition[];
}
