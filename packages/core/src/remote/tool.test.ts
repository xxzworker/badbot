import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backgroundStarter, type ForegroundHandOff } from "../jobs/tools.js";
import type { JobRuntime } from "../jobs/runtime.js";
import { REMOTE_FILE_MAX_BYTES } from "./ssh.js";
import { createSshTool, findHost, SSH_READ_HEAD_BYTES, type SshHostInfo } from "./tool.js";

const HOSTS: SshHostInfo[] = [
  { id: "dev-box", name: "开发机", host: "10.0.0.2", port: 22, user: "dev", dir: "/home/dev/work" },
  { id: "prod", name: "线上服务器", host: "example.com", port: 2222, user: "ubuntu", dir: "~/app" },
];

interface Call {
  id: string;
  command: string;
  options: { cwd?: string; timeout?: number } | undefined;
}

function makeTool(options: { handOff?: ForegroundHandOff; hosts?: SshHostInfo[]; files?: Record<string, string>; onApprove?: () => void; execResults?: Array<{ stdout?: string; stderr?: string; exitCode?: number | null; timedOut?: boolean; interrupted?: boolean }> } = {}) {
  const calls: Call[] = [];
  const approvals: Array<{ botId: string; command: string; reason?: string }> = [];
  const results = options.execResults ?? [{}];
  const ssh = {
    run: async (id: string, command: string, cwd: string, timeoutSec: number) => {
      calls.push({ id, command, options: { cwd, timeout: timeoutSec } });
      const next = results[Math.min(calls.length - 1, results.length - 1)] ?? {};
      return {
        output: Buffer.from(`${next.stdout ?? ""}${next.stderr ?? ""}`),
        exitCode: next.exitCode === undefined ? 0 : next.exitCode,
        timedOut: next.timedOut === true,
        ...(next.interrupted === true ? { interrupted: true } : {}),
      };
    },
  };
  const files = new Map<string, string>(Object.entries(options.files ?? {}));
  (ssh as Record<string, unknown>).readHead = async (_id: string, _cwd: string, path: string, maxBytes: number) => {
    const content = files.get(path);
    if (content === undefined) throw new Error("读取远程文件失败");
    const data = Buffer.from(content);
    return { data: data.subarray(0, maxBytes), truncated: data.length > maxBytes, size: data.length };
  };
  (ssh as Record<string, unknown>).writeOperations = () => ({
    writeFile: async (path: string, content: string) => {
      files.set(path, content);
    },
  });
  const tool = createSshTool({
    botId: "bot-1",
    listHosts: () => options.hosts ?? HOSTS,
    ssh,
    approvalGate: {
      ensure: async (botId: string, command: string, reason?: string) => {
        approvals.push({ botId, command, ...(reason === undefined ? {} : { reason }) });
        options.onApprove?.();
      },
    },
    ...(options.handOff === undefined ? {} : { handOff: options.handOff }),
  });
  return { tool, calls, approvals, files };
}

async function run(tool: ReturnType<typeof createSshTool>, params: Record<string, unknown> & { host: string }) {
  type Context = Parameters<typeof tool.execute>[4];
  return await tool.execute("call-1", params, undefined, undefined, undefined as unknown as Context);
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("");
}

describe("ssh tool", () => {
  it("matches hosts by id or display name", () => {
    expect(findHost(HOSTS, "dev-box")?.id).toBe("dev-box");
    expect(findHost(HOSTS, "开发机")?.id).toBe("dev-box");
    expect(findHost(HOSTS, "  DEV-BOX ")?.id).toBe("dev-box");
    expect(findHost(HOSTS, "nope")).toBeUndefined();
  });

  it("gives a command ten minutes when it can move to the background, two minutes otherwise", async () => {
    const handOff: ForegroundHandOff = { ownerWaiting: () => false, start: () => Promise.reject(new Error("no job")) };
    const plain = makeTool({});
    await run(plain.tool, { host: "dev-box", command: "make build" });
    const moving = makeTool({ handOff });
    await run(moving.tool, { host: "dev-box", command: "make build" });
    expect([plain.calls[0]?.options?.timeout, moving.calls[0]?.options?.timeout]).toEqual([120, 600]);
  });

  it("runs the command in the host's directory after the approval gate", async () => {
    const { tool, calls, approvals } = makeTool({ execResults: [{ stdout: "Linux box 6.1\n" }] });
    const result = await run(tool, { host: "开发机", command: "uname -a" });
    expect(calls).toEqual([{ id: "dev-box", command: "uname -a", options: { cwd: "/home/dev/work", timeout: 120 } }]);
    expect(approvals).toEqual([{ botId: "bot-1", command: "uname -a", reason: "在 开发机 上运行" }]);
    expect(textOf(result)).toBe("Linux box 6.1\nexit 0");
    expect(result.details).toMatchObject({ host: "dev-box", exitCode: 0 });
  });

  it("keeps the literal ~ in a host directory so the remote shell expands it", async () => {
    const { tool, calls } = makeTool();
    await run(tool, { host: "prod", command: "pwd" });
    expect(calls[0]?.options?.cwd).toBe("~/app");
  });

  it("lets the caller override the working directory", async () => {
    const { tool, calls } = makeTool();
    await run(tool, { host: "dev-box", command: "pwd", cwd: "/tmp" });
    expect(calls[0]?.options?.cwd).toBe("/tmp");
  });

  it("reports a non-zero exit code without throwing", async () => {
    const { tool } = makeTool({ execResults: [{ stdout: "", stderr: "no such file\n", exitCode: 2 }] });
    const result = await run(tool, { host: "dev-box", command: "cat nope" });
    expect(textOf(result)).toBe("no such file\nexit 2");
    expect(result.details).toMatchObject({ exitCode: 2 });
  });

  it("names the configured hosts when the requested one is unknown", async () => {
    const { tool, calls } = makeTool();
    await expect(run(tool, { host: "nope", command: "pwd" })).rejects.toThrow("dev-box（开发机）");
    expect(calls).toEqual([]);
  });

  it("stops a command that runs too long and points to background", async () => {
    const { tool } = makeTool({ execResults: [{ stdout: "working...\n", timedOut: true, exitCode: null }] });
    await expect(run(tool, { host: "开发机", command: "claude -p 'big task'" })).rejects.toThrow(
      /超过 120 秒，已在 开发机 上停止；如果它没响应停止，可能还在远端运行。长任务请设 background: true[\s\S]*working\.\.\./,
    );
  });

  it("returns a result instead of failing the turn when the connection drops", async () => {
    const { tool } = makeTool({ execResults: [{ stdout: "Stopping app...\n", exitCode: null, interrupted: true }] });
    const result = await run(tool, { host: "线上服务器", command: "reboot" });
    expect(textOf(result)).toContain("连接中断：线上服务器 可能正在重启（命令可能还在远端运行）");
    expect(textOf(result)).toContain("中断前的输出：\nStopping app...");
    expect(result.details).toMatchObject({ host: "prod", exitCode: null, interrupted: true });
  });

  it("drops escape codes, control bytes and private keys from what the model reads", async () => {
    const { tool, files } = makeTool({
      execResults: [{ stdout: "\u001b[32mok\u001b[0m\r\nbin\u0000ary\tkept\n" }],
      files: { "id_rsa": "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n" },
    });
    expect(textOf(await run(tool, { host: "dev-box", command: "systemctl status app" }))).toBe("ok\nbinary\tkept\nexit 0");
    expect(textOf(await run(tool, { host: "dev-box", action: "read", path: "id_rsa" }))).toBe("（已隐藏私钥内容）\n");
    expect(files.get("id_rsa")).toContain("BEGIN OPENSSH PRIVATE KEY");
  });

  it("keeps a private key out of the spilled full output", async () => {
    const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n";
    const { tool } = makeTool({ execResults: [{ stdout: `${key}${"x".repeat(SSH_READ_HEAD_BYTES + 100)}` }] });
    const text = textOf(await run(tool, { host: "dev-box", command: "cat deploy/id_rsa" }));
    const path = /全文在 (\S+?)。/u.exec(text)?.[1] ?? "";
    expect(readFileSync(path, "utf8")).not.toContain("PRIVATE KEY");
    expect(readFileSync(path, "utf8")).toContain("（已隐藏私钥内容）");
    rmSync(path, { force: true });
  });

  it("starts a background job on the host instead of running it over the connection", async () => {
    const started: Array<{ command: string; title: string; host?: string }> = [];
    const runs: string[] = [];
    const tool = createSshTool({
      botId: "bot-1",
      listHosts: () => HOSTS,
      ssh: {
        run: async (_id, command) => {
          runs.push(command);
          return { output: Buffer.from(""), exitCode: 0, timedOut: false };
        },
      },
      startBackground: async (input) => {
        started.push(input);
        return "已在后台启动";
      },
    });
    type Context = Parameters<typeof tool.execute>[4];
    const result = await tool.execute(
      "call-1",
      { host: "开发机", command: "pnpm test", background: true, title: "跑测试" },
      undefined,
      undefined,
      undefined as unknown as Context,
    );
    expect(textOf(result)).toBe("已在后台启动");
    expect(started).toEqual([{ command: "pnpm test", title: "跑测试", host: "dev-box" }]);
    expect(runs).toEqual([]);
  });

  it("rejects an ssh background command ending with a buffering pipe", async () => {
    const runs: string[] = [];
    const runtime = {
      start: async () => {
        throw new Error("must not start");
      },
    } as unknown as JobRuntime;
    const tool = createSshTool({
      botId: "bot-1",
      listHosts: () => HOSTS,
      ssh: {
        run: async (_id, command) => {
          runs.push(command);
          return { output: Buffer.from(""), exitCode: 0, timedOut: false };
        },
      },
      startBackground: backgroundStarter(runtime, "bot-1"),
    });
    type Context = Parameters<typeof tool.execute>[4];
    await expect(
      tool.execute(
        "call-1",
        { host: "开发机", command: "journalctl -u app | tail -50", background: true, title: "看日志" },
        undefined,
        undefined,
        undefined as unknown as Context,
      ),
    ).rejects.toThrow("去掉");
    expect(runs).toEqual([]);
  });

  it("keeps a cut-off output in a temp file and names it in the result", async () => {
    const long = "x".repeat(SSH_READ_HEAD_BYTES + 5_000);
    const { tool } = makeTool({ execResults: [{ stdout: long }] });
    const text = textOf(await run(tool, { host: "dev-box", command: "cat big.log" }));
    const match = /全文在 (\S+?)。/u.exec(text);
    expect(match).not.toBeNull();
    const path = match?.[1] ?? "";
    expect(readFileSync(path, "utf8")).toBe(long);
    expect(text.length).toBeLessThan(9_000);
    rmSync(path, { force: true });
  });

  it("hands back at once when the command sat on a system dialog", async () => {
    const tool = createSshTool({
      botId: "bot-1",
      listHosts: () => HOSTS,
      ssh: {
        run: async () => ({ output: Buffer.from("asking\n"), exitCode: null, timedOut: false, dialog: "开发机 的屏幕上弹出了辅助功能授权请求" }),
      },
    });
    type Context = Parameters<typeof tool.execute>[4];
    const result = await tool.execute("call-1", { host: "dev-box", command: "osascript x.js" }, undefined, undefined, undefined as unknown as Context);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("辅助功能授权请求。命令在等它，已经停止，没有等到超时");
    expect(text).toContain("停止前的输出：\nasking");
  });

  it("passes the abort signal to the remote run and rejects once it fires", async () => {
    const received: Array<AbortSignal | undefined> = [];
    const tool = createSshTool({
      botId: "bot-1",
      listHosts: () => HOSTS,
      ssh: {
        // Like SshManager.run: the remote process is stopped when the signal fires.
        run: async (_id, _command, _cwd, _timeoutSec, signal) => {
          received.push(signal);
          await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
          return { output: Buffer.from("partial\n"), exitCode: null, timedOut: false };
        },
      },
    });
    const controller = new AbortController();
    type Context = Parameters<typeof tool.execute>[4];
    const pending = tool.execute("call-1", { host: "dev-box", command: "sleep 100" }, controller.signal, undefined, undefined as unknown as Context);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(received).toEqual([controller.signal]);
  });
});

describe("ssh file actions", () => {
  it("reads a file without going through a shell command", async () => {
    const { tool, calls, approvals } = makeTool({ files: { "src/a.ts": "export const a = 1;\n" } });
    const result = await run(tool, { host: "dev-box", action: "read", path: "src/a.ts" });
    expect(textOf(result)).toContain("export const a = 1;");
    expect(calls).toHaveLength(0);
    expect(approvals).toHaveLength(0);
  });

  it("reads only the head of a big file and says how big it is", async () => {
    const { tool } = makeTool({ files: { "big.log": `${"a".repeat(SSH_READ_HEAD_BYTES)}TAIL` } });
    const text = textOf(await run(tool, { host: "dev-box", action: "read", path: "big.log" }));
    expect(text).toMatch(/^（文件共 64\.0 KB，只读了开头 64\.0 KB；/u);
    expect(text).not.toContain("TAIL");
  });

  it("refuses to edit a file too big to read whole", async () => {
    const { tool, files, approvals } = makeTool({ files: { "huge.log": "x".repeat(REMOTE_FILE_MAX_BYTES + 1) } });
    await expect(run(tool, { host: "dev-box", action: "edit", path: "huge.log", oldText: "x", newText: "y" }))
      .rejects.toThrow(/超过 16\.0 MB 不整个读/u);
    expect(files.get("huge.log")?.length).toBe(REMOTE_FILE_MAX_BYTES + 1);
    expect(approvals).toHaveLength(0);
  });

  it("replaces one unique match and refuses an ambiguous one", async () => {
    const { tool, files, approvals } = makeTool({ files: { "src/a.ts": "one\ntwo\ntwo\n" } });
    await expect(run(tool, { host: "dev-box", action: "edit", path: "src/a.ts", oldText: "two", newText: "TWO" }))
      .rejects.toThrow(/不止一次/);
    expect(files.get("src/a.ts")).toBe("one\ntwo\ntwo\n");

    await run(tool, { host: "dev-box", action: "edit", path: "src/a.ts", oldText: "one", newText: "ONE" });
    expect(files.get("src/a.ts")).toBe("ONE\ntwo\ntwo\n");
    expect(approvals.map((entry) => entry.command)).toEqual(["edit src/a.ts"]);
  });

  it("writes a whole file and still asks for approval", async () => {
    const { tool, files, approvals } = makeTool();
    const result = await run(tool, { host: "dev-box", action: "write", path: "x.md", content: "hi\n\"quoted\" $HOME\n" });
    expect(textOf(result)).toContain("已写入 x.md");
    expect(files.get("x.md")).toBe("hi\n\"quoted\" $HOME\n");
    expect(approvals).toHaveLength(1);
  });

  it("preserves changes made while an edit waits for approval", async () => {
    const { tool, files } = makeTool({
      files: { "a.txt": "one\ntwo\n" },
      onApprove: () => { files.set("a.txt", "one\nowner's new content\n"); },
    });
    await expect(run(tool, { host: "dev-box", action: "edit", path: "a.txt", oldText: "one", newText: "ONE" }))
      .rejects.toThrow("已变化");
    expect(files.get("a.txt")).toBe("one\nowner's new content\n");
  });

  it("always has a title parameter, even without a background starter", () => {
    const { tool } = makeTool();
    expect(JSON.stringify(tool.parameters)).toContain("一小句人话");
    expect(JSON.stringify(tool.parameters)).not.toMatch(/"background"/);
  });
});

describe("ssh file transfer", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A workspace and media directory on this side; upload/download record calls and copy bytes. */
  function makeTransferTool(remote: { sha256?: boolean; fail?: string } = {}) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pibot-ssh-transfer-")));
    roots.push(root);
    const workspace = join(root, "workspace");
    const mediaDir = join(root, "media");
    mkdirSync(workspace);
    mkdirSync(mediaDir);
    const remoteFiles = new Map<string, Buffer>();
    const calls: Array<{ action: string; id: string; cwd: string; local: string; remote: string }> = [];
    const approvals: string[] = [];
    const digest = (bytes: Buffer) => ({ bytes: bytes.length, ...(remote.sha256 === false ? {} : { sha256: "f".repeat(64) }) });
    const tool = createSshTool({
      botId: "bot-1",
      listHosts: () => HOSTS,
      local: { cwd: workspace, mediaDir },
      ssh: {
        run: async () => ({ output: Buffer.alloc(0), exitCode: 0, timedOut: false }),
        upload: async (id, cwd, local, remotePath) => {
          calls.push({ action: "upload", id, cwd, local, remote: remotePath });
          if (remote.fail !== undefined) throw new Error(remote.fail);
          const bytes = readFileSync(local);
          remoteFiles.set(remotePath, bytes);
          return digest(bytes);
        },
        download: async (id, cwd, remotePath, local) => {
          calls.push({ action: "download", id, cwd, local, remote: remotePath });
          if (remote.fail !== undefined) throw new Error(remote.fail);
          const bytes = remoteFiles.get(remotePath) ?? Buffer.from([0, 1, 2, 255]);
          writeFileSync(local, bytes);
          return digest(bytes);
        },
      },
      approvalGate: { ensure: async (_botId, command) => { approvals.push(command); } },
    });
    return { tool, calls, approvals, workspace, mediaDir, root, remoteFiles };
  }

  it("sends an image the chat received by its link, under its own name", async () => {
    const { tool, calls, approvals, mediaDir } = makeTransferTool();
    writeFileSync(join(mediaDir, "a1b2.png"), Buffer.from([137, 80, 78, 71, 0, 255]));
    const result = await run(tool, { host: "dev-box", action: "upload", localPath: "/api/v1/media/a1b2.png" });
    expect(calls).toEqual([{ action: "upload", id: "dev-box", cwd: "/home/dev/work", local: join(mediaDir, "a1b2.png"), remote: "a1b2.png" }]);
    expect(approvals).toEqual(["upload /api/v1/media/a1b2.png -> a1b2.png"]);
    expect(textOf(result)).toContain("已传到 开发机：a1b2.png（6 B，SHA-256 一致）");
  });

  it("sends a workspace file and refuses anything outside the workspace and media", async () => {
    const { tool, calls, approvals, workspace, root } = makeTransferTool();
    mkdirSync(join(workspace, "logs"));
    writeFileSync(join(workspace, "logs", "run.tar.gz"), Buffer.from([31, 139, 8, 0]));
    await run(tool, { host: "dev-box", action: "upload", localPath: "logs/run.tar.gz", path: "inbox/run.tar.gz" });
    expect(calls[0]?.remote).toBe("inbox/run.tar.gz");

    writeFileSync(join(root, "secret.txt"), "x");
    symlinkSync(join(root, "secret.txt"), join(workspace, "link.txt"));
    await expect(run(tool, { host: "dev-box", action: "upload", localPath: join(root, "secret.txt") })).rejects.toThrow("只能上传工作区里的文件");
    await expect(run(tool, { host: "dev-box", action: "upload", localPath: "link.txt" })).rejects.toThrow("只能上传工作区里的文件");
    await expect(run(tool, { host: "dev-box", action: "upload", localPath: "logs" })).rejects.toThrow("目录先打包");
    await expect(run(tool, { host: "dev-box", action: "upload", localPath: "missing.png" })).rejects.toThrow("本机找不到文件");
    await expect(run(tool, { host: "dev-box", action: "upload" })).rejects.toThrow("需要 localPath");
    expect(calls).toHaveLength(1);
    expect(approvals).toHaveLength(1);
  });

  it("fetches a remote file into the workspace only", async () => {
    const { tool, calls, approvals, workspace, root } = makeTransferTool();
    const result = await run(tool, { host: "dev-box", action: "download", path: "out/shot.png", localPath: "from-dev/shot.png" });
    expect(readFileSync(join(workspace, "from-dev", "shot.png"))).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(textOf(result)).toContain("存在工作区 from-dev/shot.png（4 B，SHA-256 一致）");
    expect(approvals).toHaveLength(0);

    await run(tool, { host: "dev-box", action: "download", path: "/tmp/report.pdf" });
    expect(calls[1]?.local).toBe(join(workspace, "report.pdf"));

    symlinkSync(root, join(workspace, "escape"));
    await expect(run(tool, { host: "dev-box", action: "download", path: "a", localPath: "../a" })).rejects.toThrow("只能下载到工作区里");
    await expect(run(tool, { host: "dev-box", action: "download", path: "a", localPath: join(root, "a") })).rejects.toThrow("只能下载到工作区里");
    await expect(run(tool, { host: "dev-box", action: "download", path: "a", localPath: "escape/new/a" })).rejects.toThrow("只能下载到工作区里");
    await expect(run(tool, { host: "dev-box", action: "download", path: "a", localPath: "from-dev" })).rejects.toThrow("是个目录");
    await expect(run(tool, { host: "dev-box", action: "download" })).rejects.toThrow("需要 path");
    expect(calls).toHaveLength(2);
  });

  it("says when only the size could be checked, and passes transfer failures on", async () => {
    const sizeOnly = makeTransferTool({ sha256: false });
    const result = await run(sizeOnly.tool, { host: "dev-box", action: "download", path: "a.bin" });
    expect(textOf(result)).toContain("大小一致；对方没有 sha256 工具");

    const broken = makeTransferTool({ fail: "上传中断：连接中断，远端可能正在重启" });
    writeFileSync(join(broken.workspace, "a.png"), "x");
    await expect(run(broken.tool, { host: "dev-box", action: "upload", localPath: "a.png" })).rejects.toThrow("上传中断");
  });

  it("explains it cannot transfer where this side is not wired up", async () => {
    const { tool } = makeTool();
    await expect(run(tool, { host: "dev-box", action: "upload", localPath: "a.png" })).rejects.toThrow("这里不能传文件");
  });
});
