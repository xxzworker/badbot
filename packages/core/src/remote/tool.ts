import { mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { cutOutput } from "../exec/output-cut.js";
import { BACKGROUND_TITLE_REQUIRED, TITLE_DESCRIPTION, TITLE_DESCRIPTION_WITH_JOB, WAIT_LOOP_DESCRIPTION } from "../exec/shell-tools.js";
import { HAND_OFF_LIMIT_MS, runHandingOff, type BackgroundStarter, type ForegroundHandOff } from "../jobs/tools.js";
import { formatSize, isInside, mediaFileNameOf } from "../tools/attach-file.js";
import { textToolResult } from "../tools/result.js";
import { cleanRemoteOutput, redactSecrets, SecretOutputRedactor } from "./output.js";
import { dialogStopped, fileTooLarge, REMOTE_FILE_MAX_BYTES, type FileTransfer, type RemoteHead } from "./ssh.js";

export const SSH_TOOL_NAME = "ssh";
/** action=read shows this much of a file's head; command output is cut by exec/output-cut.ts. */
export const SSH_READ_HEAD_BYTES = 64 * 1024;

export interface SshHostInfo {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  dir: string;
}

export interface SshToolOptions {
  botId: string;
  listHosts: () => SshHostInfo[];
  ssh: {
    run: (
      id: string,
      command: string,
      cwd: string,
      timeoutSec: number,
      signal?: AbortSignal,
      onData?: (chunk: Buffer) => void,
    ) => Promise<{
      output: Buffer;
      exitCode: number | null;
      timedOut: boolean;
      interrupted?: boolean;
      dialog?: string;
    }>;
    /** The same reads and writes the bound-machine read/write tools use. */
    readHead?: (id: string, cwd: string, path: string, maxBytes: number, signal?: AbortSignal) => Promise<RemoteHead>;
    writeOperations?: (id: string, cwd: string, signal?: AbortSignal) => { writeFile: (path: string, content: string) => Promise<void> };
    /** Byte-exact copies between this machine and the host, checked by size and SHA-256. */
    upload?: (id: string, cwd: string, localPath: string, remotePath: string, signal?: AbortSignal) => Promise<FileTransfer>;
    download?: (id: string, cwd: string, remotePath: string, localPath: string, signal?: AbortSignal) => Promise<FileTransfer>;
  };
  /** This machine's side of upload/download: the workspace, and the media directory behind chat links. */
  local?: { cwd: string; mediaDir: string };
  approvalGate?: { ensure(botId: string, command: string, reason?: string, signal?: AbortSignal): Promise<void> };
  timeoutSec?: number;
  /** Enables `background: true` (a bot's own session; helpers run in the foreground only). */
  startBackground?: BackgroundStarter;
  /** Moves a long foreground command to the background when the owner writes (a bot's own session). */
  handOff?: ForegroundHandOff;
}

/** Everything the model sees goes through here: no escapes, no control bytes, no key material. */
function readable(text: string): string {
  return redactSecrets(cleanRemoteOutput(text));
}

/** Reading a file wants its head, not its tail; the note says how much was left out. */
function headNote(head: RemoteHead): string {
  if (!head.truncated) return "";
  const total = head.size === undefined ? "没有尽头（设备或管道）" : `共 ${formatSize(head.size)}`;
  return `（文件${total}，只读了开头 ${formatSize(SSH_READ_HEAD_BYTES)}；后面的部分用 action=run 配合 tail、sed -n 看）\n`;
}

/** Command output: the same cut as bash (head, failure lines, tail; the rest on disk). */
function truncateOutput(text: string): string {
  return cutOutput(text, undefined, "pibot-ssh");
}

/** `host` matches either the id or the display name, case-insensitively. */
export function findHost(hosts: readonly SshHostInfo[], wanted: string): SshHostInfo | undefined {
  const key = wanted.trim().toLowerCase();
  if (key === "") return undefined;
  return hosts.find((host) => host.id.toLowerCase() === key || host.name.toLowerCase() === key);
}

export function describeHosts(hosts: readonly SshHostInfo[]): string {
  return hosts.map((host) => `${host.id}（${host.name}）`).join("、");
}

type FileAction = "read" | "write" | "edit";
type TransferAction = "upload" | "download";

/** Where a missing directory would be created: its nearest existing ancestor, resolved. */
async function existingAncestor(path: string): Promise<string> {
  for (let current = path; ; current = dirname(current)) {
    try {
      return await realpath(current);
    } catch {
      if (dirname(current) === current) throw new Error(`本机路径无效：${path}`);
    }
  }
}

/** A file to send: one in the workspace, or one the chat received (its link, or its path under media). */
async function uploadSource(local: { cwd: string; mediaDir: string }, raw: string): Promise<string> {
  const fileName = mediaFileNameOf(raw);
  let source: string;
  try {
    source = await realpath(fileName === undefined ? resolve(local.cwd, raw) : join(local.mediaDir, fileName));
  } catch {
    throw new Error(`本机找不到文件：${raw}`);
  }
  const roots = await Promise.all([local.cwd, local.mediaDir].map((dir) => realpath(dir).catch(() => undefined)));
  if (!roots.some((root) => root !== undefined && isInside(root, source))) {
    throw new Error(`只能上传工作区里的文件或对话里收到的文件，${raw} 不在其中`);
  }
  if (!(await stat(source)).isFile()) throw new Error(`${raw} 不是文件：目录先打包成 tar 再上传`);
  return source;
}

/** Where a download lands: inside the workspace only, parents created on the way. */
async function downloadTarget(workspace: string, raw: string): Promise<string> {
  const root = await realpath(workspace);
  const target = resolve(root, raw);
  if (!isInside(root, target) || !isInside(root, resolve(await existingAncestor(dirname(target)), basename(target)))) {
    throw new Error(`只能下载到工作区里（${workspace}）`);
  }
  await mkdir(dirname(target), { recursive: true });
  const info = await stat(target).catch(() => undefined);
  if (info?.isDirectory() === true) throw new Error(`${raw} 是个目录：localPath 要写到文件名`);
  return target;
}

/**
 * Copy a file between this machine and the host, byte for byte. Images, PDFs and archives go
 * this way: through a command or write they would come out mangled or cut off.
 */
async function runTransfer(
  action: TransferAction,
  host: SshHostInfo,
  params: Record<string, unknown>,
  options: SshToolOptions,
  signal?: AbortSignal,
) {
  const remoteRaw = typeof params.path === "string" ? params.path.trim() : "";
  const localRaw = typeof params.localPath === "string" ? params.localPath.trim() : "";
  const { local } = options;
  // SshManager's methods need their instance.
  const upload = options.ssh.upload?.bind(options.ssh);
  const download = options.ssh.download?.bind(options.ssh);
  if (local === undefined || upload === undefined || download === undefined) throw new Error("这里不能传文件：告诉用户");
  const checked = (result: FileTransfer): string =>
    result.sha256 === undefined ? `${formatSize(result.bytes)}，大小一致；对方没有 sha256 工具，没校验内容` : `${formatSize(result.bytes)}，SHA-256 一致`;
  if (action === "upload") {
    if (localRaw === "") throw new Error("action=upload 需要 localPath：本机文件，或对话里收到的图片/文件链接");
    const source = await uploadSource(local, localRaw);
    const remotePath = remoteRaw === "" ? basename(source) : remoteRaw;
    await options.approvalGate?.ensure(options.botId, `upload ${localRaw} -> ${remotePath}`, `把文件传到 ${host.name}`, signal);
    const result = await upload(host.id, host.dir, source, remotePath, signal);
    return textToolResult(`已传到 ${host.name}：${remotePath}（${checked(result)}）`, { host: host.id, path: remotePath, action, bytes: result.bytes });
  }
  if (remoteRaw === "") throw new Error("action=download 需要 path：对方电脑上的文件");
  const target = await downloadTarget(local.cwd, localRaw === "" ? posix.basename(remoteRaw) : localRaw);
  const result = await download(host.id, host.dir, remoteRaw, target, signal);
  const shown = relative(await realpath(local.cwd), target);
  return textToolResult(
    `已从 ${host.name} 取回 ${remoteRaw}，存在工作区 ${shown}（${checked(result)}）。图片用 read 看，要给用户就用 attach_file。`,
    { host: host.id, path: remoteRaw, localPath: shown, action, bytes: result.bytes },
  );
}

/**
 * Read, replace or rewrite a file over the same path the bound-machine tools use.
 * Going through a shell command instead is what turns a small edit into a quoting problem.
 */
async function runFileAction(
  action: FileAction,
  host: SshHostInfo,
  params: Record<string, unknown>,
  options: SshToolOptions,
  signal?: AbortSignal,
) {
  const path = typeof params.path === "string" ? params.path.trim() : "";
  if (path === "") throw new Error("path 不能为空");
  // SshManager's methods need their instance.
  const readHead = options.ssh.readHead?.bind(options.ssh);
  const write = options.ssh.writeOperations?.(host.id, host.dir, signal);
  if (readHead === undefined || write === undefined) {
    throw new Error("这台电脑还没开通文件读写（SSH 没配好）：改用 action=run 在对面执行命令，或告诉用户");
  }
  if (action === "read") {
    const head = await readHead(host.id, host.dir, path, SSH_READ_HEAD_BYTES, signal);
    // A cut can land inside a multi-byte character; drop the broken tail.
    const text = head.data.toString("utf8");
    const content = head.truncated ? text.replace(/\uFFFD$/u, "") : text;
    return textToolResult(headNote(head) + redactSecrets(content), { host: host.id, path, action });
  }
  if (action === "write") {
    const content = typeof params.content === "string" ? params.content : undefined;
    if (content === undefined) throw new Error("action=write 需要 content");
    await options.approvalGate?.ensure(options.botId, `write ${path}`, `在 ${host.name} 上写入文件`, signal);
    await write.writeFile(path, content);
    return textToolResult(`已写入 ${path}（${String(content.length)} 字符）`, { host: host.id, path, action });
  }
  const oldText = typeof params.oldText === "string" ? params.oldText : "";
  const newText = typeof params.newText === "string" ? params.newText : undefined;
  if (oldText === "") throw new Error("action=edit 需要 oldText");
  if (newText === undefined) throw new Error("action=edit 需要 newText");
  const whole = await readHead(host.id, host.dir, path, REMOTE_FILE_MAX_BYTES, signal);
  if (whole.truncated) throw new Error(fileTooLarge(whole.size));
  const before = whole.data.toString("utf8");
  const at = before.indexOf(oldText);
  if (at < 0) throw new Error(`${path} 里找不到这段原文，先读一遍再改`);
  if (before.indexOf(oldText, at + 1) >= 0) throw new Error(`${path} 里这段原文出现不止一次，多带几行让它唯一`);
  await options.approvalGate?.ensure(options.botId, `edit ${path}`, `在 ${host.name} 上修改文件`, signal);
  const latest = await readHead(host.id, host.dir, path, REMOTE_FILE_MAX_BYTES, signal);
  if (latest.truncated || !latest.data.equals(whole.data)) {
    throw new Error(`${path} 在等待确认时已变化，先重新读取再修改`);
  }
  await write.writeFile(path, before.slice(0, at) + newText + before.slice(at + oldText.length));
  const line = before.slice(0, at).split("\n").length;
  return textToolResult(`已修改 ${path}（第 ${String(line)} 行）`, { host: host.id, path, action });
}

/**
 * One tool for every configured remote machine. The read/write/edit/bash tools follow the bot's
 * bound machine; this one reaches any host the owner has added, using pibot's own keys.
 */
export function createSshTool(options: SshToolOptions) {
  const { startBackground } = options;
  return defineTool({
    name: SSH_TOOL_NAME,
    label: "远程电脑",
    description:
      "在配置的远程电脑上执行命令并返回输出（host 填 id 或名称），前台超过两分钟会被停。本机能做的事不要绕到远程。"
      + "改远程代码用 action=read/write/edit；图片、PDF、压缩包这类文件用 upload 传过去、download 取回本机工作区，有校验不会损坏。"
      + "要让那台电脑（或上面的 agent）看到用户发来的文件，先 upload，再在命令里用那条路径。别把文件内容拼进命令或 base64，引号、换行、长度都会坏。"
      + (startBackground === undefined
        ? ""
        : "长任务设 background: true，在那台电脑的配置目录里后台跑，结束时自动叫醒你并带上输出。后台日志别用 `| tail`、`| grep` 收尾，管道末端要等结束才吐字，日志会一直空着。" + WAIT_LOOP_DESCRIPTION),
    parameters: Type.Object({
      host: Type.String({ description: "电脑的 id 或名称" }),
      command: Type.Optional(Type.String({ description: "要执行的命令（action=run 时必填）" })),
      action: Type.Optional(Type.String({
        description: "run（默认）执行命令；read 读文件；write 整个写入；edit 精确替换一处；upload 把本机文件传过去；download 把那边的文件取回本机工作区",
      })),
      path: Type.Optional(Type.String({ description: "那台电脑上的文件路径，相对它的默认目录。upload 时省略就用原文件名" })),
      localPath: Type.Optional(Type.String({ description: "upload/download 时本机这边的文件：工作区里的路径，或对话里收到的图片/文件链接（/api/v1/media/…，只能 upload）。download 时省略就用原文件名存到工作区" })),
      content: Type.Optional(Type.String({ description: "action=write 的新内容（整文件）" })),
      oldText: Type.Optional(Type.String({ description: "action=edit 要被替换的原文，必须在这台电脑上唯一匹配" })),
      newText: Type.Optional(Type.String({ description: "action=edit 替换成什么" })),
      cwd: Type.Optional(Type.String({ description: "工作目录；默认用这台电脑配置的目录（后台运行时不能改）" })),
      title: Type.Optional(
        Type.String({
          description:
            startBackground === undefined ? TITLE_DESCRIPTION : TITLE_DESCRIPTION_WITH_JOB,
        }),
      ),
      ...(startBackground === undefined
        ? {}
        : {
            background: Type.Optional(Type.Boolean({ description: "放到后台，结束时自动叫醒你" })),
          }),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const hosts = options.listHosts();
      const host = findHost(hosts, params.host);
      if (host === undefined) {
        const known = describeHosts(hosts);
        throw new Error(known === "" ? "还没有配置远程电脑。" : `没有这台电脑，可用的是：${known}`);
      }
      const action = "action" in params && typeof params.action === "string" ? params.action.trim() : "run";
      if (action === "read" || action === "write" || action === "edit") {
        return runFileAction(action, host, params, options, signal);
      }
      if (action === "upload" || action === "download") return runTransfer(action, host, params, options, signal);
      if (action !== "run") throw new Error("action 只能是 run、read、write、edit、upload 或 download");
      const command = ("command" in params && typeof params.command === "string" ? params.command : "").trim();
      if (command === "") throw new Error("命令不能为空");
      if (startBackground !== undefined && "background" in params && params.background === true) {
        const title = ("title" in params && typeof params.title === "string" ? params.title.trim() : "");
        if (title === "") throw new Error(BACKGROUND_TITLE_REQUIRED);
        return textToolResult(await startBackground({ command, title, host: host.id }));
      }
      await options.approvalGate?.ensure(options.botId, command, `在 ${host.name} 上运行`, signal);
      const cwd = params.cwd === undefined || params.cwd.trim() === "" ? host.dir : params.cwd.trim();
      // Like bash: a command that can move to the background gets ten minutes and moves at two.
      const autoHandOff = options.timeoutSec === undefined && options.handOff !== undefined;
      const timeoutSec = options.timeoutSec ?? (autoHandOff ? 600 : 120);
      const title = ("title" in params && typeof params.title === "string" ? params.title.trim() : "")
        || `${host.name}：${(command.split("\n")[0] ?? "").slice(0, 40)}`;
      return runHandingOff(options.handOff, { title, command, machine: host.name }, signal, onUpdate, async (callSignal, callUpdate) => {
        const redactor = new SecretOutputRedactor();
        let tail = "";
        const pushTail = (raw: string): void => {
          const clean = cleanRemoteOutput(raw);
          if (clean === "") return;
          tail = `${tail}${clean}`;
          if (tail.length > 8192) tail = tail.slice(-8192);
          callUpdate?.(textToolResult(tail));
        };
        let result: Awaited<ReturnType<typeof options.ssh.run>>;
        try {
          result = await options.ssh.run(host.id, command, cwd, timeoutSec, callSignal, (chunk) => {
            pushTail(redactor.write(chunk));
          });
        } finally {
          pushTail(redactor.end());
        }
        if (callSignal?.aborted === true) throw new Error("aborted");
        const output = readable(result.output.toString("utf8")).trimEnd();
        if (result.interrupted === true) {
          // Rebooting the machine is a normal step, not a failed turn: hand the model a result
          // that names what happened and leaves the retry to it.
          return textToolResult(
            `连接中断：${host.name} 可能正在重启（命令可能还在远端运行）。等机器回来后重试。`
            + (output === "" ? "" : `\n中断前的输出：\n${truncateOutput(output)}`),
            { host: host.id, exitCode: null, interrupted: true },
          );
        }
        if (result.dialog !== undefined) {
          return textToolResult(
            dialogStopped(result.dialog) + (output === "" ? "" : `\n停止前的输出：\n${truncateOutput(output)}`),
            { host: host.id, exitCode: null, dialog: true },
          );
        }
        if (result.timedOut) {
          throw new Error(
            `命令超过 ${String(timeoutSec)} 秒，已在 ${host.name} 上停止；如果它没响应停止，可能还在远端运行。`
            + "长任务请设 background: true 放到后台，结束时会自动叫醒你。"
            + (output === "" ? "" : `\n停止前的输出：\n${truncateOutput(output)}`),
          );
        }
        const exit = result.exitCode ?? -1;
        const text = output === "" ? `（无输出）\nexit ${String(exit)}` : `${truncateOutput(output)}\nexit ${String(exit)}`;
        return textToolResult(text, { host: host.id, exitCode: exit });
      }, autoHandOff ? HAND_OFF_LIMIT_MS : undefined);
    },
  });
}
