/**
 * qa-tools-edge: where the file tools stop.
 * Symlinks and `..` out of the workspace, pibot's own secret files, FIFOs, and attach_file.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShellToolDefinitions } from "./shell-tools.js";
import { isInside, storeWorkspaceFile } from "../tools/attach-file.js";
import { touchesSecretFiles } from "./child-env.js";
import { remotePathInside } from "../remote/ssh.js";

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

interface ToolDef {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd?: string },
  ) => Promise<ToolResult>;
}

function resultText(result: ToolResult): string {
  return result.content
    .flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : []))
    .join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("qa: file tools and pibot's secret files", () => {
  let tempRoot: string;
  let workspace: string;
  let outsideDir: string;
  let dataDir: string;
  let tools: ToolDef[];

  function tool(name: string): ToolDef {
    const found = tools.find((entry) => entry.name === name);
    if (found === undefined) throw new Error(`${name} tool missing`);
    return found;
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "pibot-qa-files-"));
    dataDir = join(tempRoot, "data");
    workspace = join(dataDir, "workspace");
    outsideDir = join(tempRoot, "outside");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(dataDir, "ssh"), { recursive: true });
    mkdirSync(join(dataDir, "backups"), { recursive: true });
    writeFileSync(join(dataDir, "secrets.json"), JSON.stringify({ token: "s3cret" }));
    writeFileSync(join(dataDir, "pibot.db"), "db");
    writeFileSync(join(dataDir, "ssh", "id_ed25519"), "PRIVATE KEY");
    writeFileSync(join(dataDir, "backups", "backup.tar"), "all of the above");
    writeFileSync(join(outsideDir, "owner-notes.txt"), "outside");
    tools = createShellToolDefinitions({ botId: "qa", cwd: workspace, dataDir }) as unknown as ToolDef[];
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("still reads an ordinary file that happens to be named secrets.json in the workspace", async () => {
    writeFileSync(join(workspace, "secrets.json"), "not pibot's");
    const result = await tool("read").execute("plain", { path: "secrets.json" });
    expect(resultText(result)).toBe("not pibot's");
  });

  it("refuses a symlink in the workspace that points at secrets.json", async () => {
    symlinkSync(join(dataDir, "secrets.json"), join(workspace, "link.json"));
    await expect(tool("read").execute("link", { path: "link.json" })).rejects.toThrow(/私密文件/);
  });

  it("refuses a directory symlink in the workspace that points at the data dir", async () => {
    symlinkSync(dataDir, join(workspace, "d"));
    await expect(tool("read").execute("dir-link", { path: "d/secrets.json" })).rejects.toThrow(/私密文件/);
    await expect(tool("read").execute("db", { path: "d/pibot.db" })).rejects.toThrow(/私密文件/);
    await expect(tool("read").execute("key", { path: "d/ssh/id_ed25519" })).rejects.toThrow(/私密文件/);
    await expect(tool("read").execute("backup", { path: "d/backups/backup.tar" })).rejects.toThrow(/私密文件/);
  });

  it("refuses a ../ path into the data dir and an absolute path", async () => {
    await expect(tool("read").execute("dots", { path: "../secrets.json" })).rejects.toThrow(/私密文件/);
    await expect(tool("read").execute("abs", { path: join(dataDir, "secrets.json") })).rejects.toThrow(/私密文件/);
  });

  it("reads files outside the workspace by design (only writes are bounded)", async () => {
    const result = await tool("read").execute("outside", { path: join(outsideDir, "owner-notes.txt") });
    expect(resultText(result)).toBe("outside");
  });

  it("refuses writing through a file symlink pointing outside the workspace", async () => {
    const target = join(outsideDir, "owner-notes.txt");
    symlinkSync(target, join(workspace, "note.txt"));
    await expect(tool("write").execute("symlink-write", { path: "note.txt", content: "no" })).rejects.toThrow(
      /只能修改工作区内的文件/,
    );
    expect(readFileSync(target, "utf8")).toBe("outside");
  });

  it("refuses a FIFO before opening a read that would outlive cancellation", async () => {
    const fifo = join(workspace, "pipe");
    execFileSync("mkfifo", [fifo]);
    const controller = new AbortController();
    let settled = false;
    const reading = tool("read")
      .execute("fifo", { path: fifo }, controller.signal)
      .then(() => "read unexpectedly succeeded", (error: unknown) => error instanceof Error ? error.message : String(error))
      .finally(() => {
        settled = true;
      });
    await sleep(300);
    const settledBeforeStop = settled;
    if (!settled) {
      controller.abort();
      // Clean up the old implementation's blocked read, even when the assertion fails.
      await fsWriteFile(fifo, "");
      await sleep(100);
    }
    const message = await reading;
    expect(settledBeforeStop).toBe(true);
    expect(message).toContain("普通文件");
  });

  it("asks for approval when bash names a secrets.json anywhere, even outside the data dir", () => {
    // isPibotSecretPath only guards reads; touchesSecretFiles matches the file name anywhere,
    // so a workspace file called secrets.json is treated as pibot's own secret.
    expect(touchesSecretFiles("cat secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat notes/secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat notes.txt", dataDir)).toBe(false);
  });

  it("keeps credentials and transcripts out of read, and asks before bash reads them", async () => {
    // ${dataDir}/agent/auth.json holds the provider credentials and sessions/*.jsonl every transcript.
    mkdirSync(join(dataDir, "agent"), { recursive: true });
    mkdirSync(join(dataDir, "sessions"), { recursive: true });
    writeFileSync(join(dataDir, "agent", "auth.json"), '{"openai":{"key":"sk-live"}}');
    writeFileSync(join(dataDir, "sessions", "main.jsonl"), '{"content":"private chat"}');
    for (const path of ["../agent/auth.json", "../sessions/main.jsonl"]) {
      await expect(tool("read").execute(path, { path })).rejects.toThrow(/私密文件/);
      expect(touchesSecretFiles(`cat ${path}`, dataDir), path).toBe(true);
    }
  });

  it("still reads job logs and media: check_job hands the model a log path", async () => {
    mkdirSync(join(dataDir, "media"), { recursive: true });
    mkdirSync(join(dataDir, "jobs"), { recursive: true });
    writeFileSync(join(dataDir, "media", "photo.png"), "media-bytes");
    writeFileSync(join(dataDir, "jobs", "job.log"), "log line");
    for (const [path, expected] of [
      ["../media/photo.png", "media-bytes"],
      ["../jobs/job.log", "log line"],
    ] as const) {
      const result = await tool("read").execute(path, { path });
      expect(resultText(result), path).toContain(expected);
      expect(touchesSecretFiles(`cat ${path}`, dataDir), path).toBe(false);
    }
  });

  it("a workspace folder named agent or sessions is the bot's own", () => {
    expect(touchesSecretFiles("cat ./agent/notes.md", dataDir)).toBe(false);
    expect(touchesSecretFiles("ls sessions/", dataDir)).toBe(false);
  });
});

describe("qa: attach_file and remote paths with ..-prefixed names", () => {
  let tempRoot: string;
  let workspace: string;
  let mediaDir: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "pibot-qa-attach-"));
    workspace = join(tempRoot, "workspace");
    mediaDir = join(tempRoot, "media");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("treats ..notes.txt as a name, not as a parent directory", () => {
    expect(isInside(workspace, join(workspace, "..notes.txt"))).toBe(true);
    expect(isInside(workspace, join(workspace, "..cache", "x.txt"))).toBe(true);
    expect(isInside(workspace, join(workspace, "..", "x.txt"))).toBe(false);
    expect(isInside(workspace, tempRoot)).toBe(false);
  });

  it("attaches a workspace file whose name starts with two dots", async () => {
    writeFileSync(join(workspace, "..notes.txt"), "hi");
    const stored = await storeWorkspaceFile({ cwd: workspace, mediaDir, mediaUrl: (name) => `/media/${name}` }, "..notes.txt");
    expect(stored.name).toBe("..notes.txt");
  });

  it("refuses attaching through a symlink that points outside the workspace", async () => {
    writeFileSync(join(tempRoot, "outside.txt"), "outside");
    symlinkSync(join(tempRoot, "outside.txt"), join(workspace, "link.txt"));
    await expect(
      storeWorkspaceFile({ cwd: workspace, mediaDir, mediaUrl: (name) => `/media/${name}` }, "link.txt"),
    ).rejects.toThrow(/只能附上工作区内的文件/);
  });

  it("treats a remote ..-prefixed name as a path inside the remote directory", () => {
    expect(remotePathInside("/srv/app", "..notes.txt")).toBe("/srv/app/..notes.txt");
    expect(remotePathInside("/srv/app", "..cache/x")).toBe("/srv/app/..cache/x");
    expect(() => remotePathInside("/srv/app", "../etc/passwd")).toThrow(/只能修改远程工作目录内的文件/);
    expect(() => remotePathInside("/srv/app", "/etc/passwd")).toThrow(/只能修改远程工作目录内的文件/);
  });
});
