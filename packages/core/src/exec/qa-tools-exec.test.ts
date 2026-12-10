/**
 * qa-tools-edge: edge cases for the foreground shell tool.
 * Huge/binary output, commands that never end, background children and stop, CJK/emoji paths.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShellToolDefinitions } from "./shell-tools.js";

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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await sleep(50);
  }
  return !alive(pid);
}

async function waitForFile(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await sleep(20);
  }
  throw new Error(`file never appeared: ${path}`);
}

describe("qa: bash output size and shape", () => {
  let workspace: string;
  let bash: ToolDef;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "pibot-qa-exec-"));
    const tools = createShellToolDefinitions({ botId: "qa", cwd: workspace }) as unknown as ToolDef[];
    const found = tools.find((tool) => tool.name === "bash");
    if (found === undefined) throw new Error("bash tool missing");
    bash = found;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("keeps a 10 MB output out of the model's context and spills the rest to a file", async () => {
    const result = await bash.execute("big", {
      command: "head -c 10485760 /dev/zero | tr '\\0' y",
    });
    const text = resultText(result);
    expect(text.length).toBeLessThan(9_000);
    const path = typeof result.details?.["fullOutputPath"] === "string" ? result.details["fullOutputPath"] : undefined;
    expect(path).toBeDefined();
    expect(text).toContain(`全文在 ${path ?? ""}`);
    if (path !== undefined) {
      expect(statSync(path).size).toBe(10_485_760);
      rmSync(path, { force: true });
    }
  }, 30_000);

  it("does not crash on binary output and marks the bytes it had to replace", async () => {
    // 0xff is never valid UTF-8, so the decoder must substitute rather than throw.
    const result = await bash.execute("binary", { command: "printf '\\377\\376\\375abc'" });
    const text = resultText(result);
    expect(text).toContain("abc");
    // Documented behavior: binary bytes reach the model as U+FFFD with no binary notice.
    expect(text).toContain("\uFFFD");
  });

  it("decodes a UTF-8 character split across two writes", async () => {
    // 中 = e4 b8 ad; written in two chunks so the streaming decoder has to hold the tail.
    const result = await bash.execute("split", { command: "printf '\\344\\270'; sleep 0.1; printf '\\255'" });
    expect(resultText(result).trim()).toBe("中");
  });

  it("stops a command that never ends and reports the timeout", async () => {
    const started = Date.now();
    await expect(bash.execute("hang", { command: "sleep 30", timeout: 0.3 })).rejects.toThrow(/timed out after 0\.3 seconds/);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("kills the whole process group when the turn is stopped", async () => {
    const pidFile = join(workspace, "pids.txt");
    const controller = new AbortController();
    const running = bash.execute(
      "stop",
      { command: `echo $$ > '${pidFile}'; sh -c 'echo $$ >> "$1"; sleep 30' sh '${pidFile}'; echo done` },
      controller.signal,
    );
    // The shell writes its own pid first and the child appends a second; wait for both.
    let pids: number[] = [];
    try {
      const deadline = Date.now() + 3_000;
      while (pids.length < 2 && Date.now() < deadline) {
        await waitForFile(pidFile);
        pids = readFileSync(pidFile, "utf8").trim().split(/\s+/).map((value) => Number.parseInt(value, 10)).filter((pid) => pid > 0);
        if (pids.length < 2) await sleep(20);
      }
      expect(pids).toHaveLength(2);
    } finally {
      controller.abort();
    }
    await expect(running).rejects.toThrow(/aborted/i);
    for (const pid of pids) {
      expect(await waitForDead(pid)).toBe(true);
    }
  });

  it("refuses detached work in a helper that cannot track background jobs", async () => {
    const pidFile = join(workspace, "bg.txt");
    let error: unknown;
    try {
      await bash.execute("bg", { command: `sleep 30 & echo $! > '${pidFile}'` });
    } catch (caught) {
      error = caught;
    }
    // Clean up the old implementation's orphan even when the regression fails.
    if (existsSync(pidFile)) {
      const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    expect(error).toBeInstanceOf(Error);
    expect(existsSync(pidFile)).toBe(false);
  });

  it("runs commands in paths with Chinese and emoji names", async () => {
    const dir = join(workspace, "中文目录", "🎉");
    const file = join(dir, "测试 文件.txt");
    const result = await bash.execute("cjk", {
      command: `mkdir -p '中文目录/🎉' && printf '你好' > '中文目录/🎉/测试 文件.txt' && cat '中文目录/🎉/测试 文件.txt'`,
    });
    expect(resultText(result).trim()).toBe("你好");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("你好");
  });

  it("runs a command from a workspace whose own path has spaces and emoji", async () => {
    const odd = join(workspace, "工作 区 🚀");
    mkdirSync(odd, { recursive: true });
    const tools = createShellToolDefinitions({ botId: "qa", cwd: odd }) as unknown as ToolDef[];
    const oddBash = tools.find((tool) => tool.name === "bash");
    if (oddBash === undefined) throw new Error("bash tool missing");
    await oddBash.execute("write", { command: "printf ok > out.txt" });
    expect(readFileSync(join(odd, "out.txt"), "utf8")).toBe("ok");
  });
});

describe("qa: write tool file names that look like a parent path", () => {
  let workspace: string;
  let write: ToolDef;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "pibot-qa-exec-name-"));
    const tools = createShellToolDefinitions({ botId: "qa", cwd: workspace }) as unknown as ToolDef[];
    const found = tools.find((tool) => tool.name === "write");
    if (found === undefined) throw new Error("write tool missing");
    write = found;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("allows a workspace file whose name starts with two dots", async () => {
    // `relative()` returns "..notes.txt" for a file inside the workspace whose name starts
    // with ".."; a plain startsWith("..") check confuses it with the parent directory.
    await write.execute("dots", { path: "..notes.txt", content: "hi" });
    expect(existsSync(join(workspace, "..notes.txt"))).toBe(true);
  });

  it("allows a workspace subdirectory whose name starts with two dots", async () => {
    mkdirSync(join(workspace, "..cache"), { recursive: true });
    await write.execute("dots-dir", { path: "..cache/x.txt", content: "hi" });
    expect(existsSync(join(workspace, "..cache/x.txt"))).toBe(true);
  });

  it("still refuses a real parent-directory escape", async () => {
    await expect(write.execute("escape", { path: "../escape.txt", content: "no" })).rejects.toThrow(/只能修改工作区内的文件/);
    expect(existsSync(join(workspace, "..", "escape.txt"))).toBe(false);
  });
});

describe("qa: read tool on large and binary files", () => {
  let workspace: string;
  let read: ToolDef;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "pibot-qa-read-"));
    const tools = createShellToolDefinitions({ botId: "qa", cwd: workspace }) as unknown as ToolDef[];
    const found = tools.find((tool) => tool.name === "read");
    if (found === undefined) throw new Error("read tool missing");
    read = found;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("truncates a 5 MB text file and tells the model how to continue", async () => {
    const path = join(workspace, "big.log");
    writeFileSync(path, "line\n".repeat(1_000_000));
    const result = await read.execute("big", { path });
    const text = resultText(result);
    expect(text.length).toBeLessThan(60_000);
    expect(text).toMatch(/more lines in file|Use offset=/);
  });

  it("does not paste a single 5 MB line into the context", async () => {
    const path = join(workspace, "one-line.txt");
    writeFileSync(path, "x".repeat(5 * 1024 * 1024));
    const result = await read.execute("one-line", { path });
    const text = resultText(result);
    expect(text.length).toBeLessThan(5_000);
    expect(text.length).toBeGreaterThan(0);
  });

  it("returns replacement characters for a binary file instead of failing", async () => {
    const path = join(workspace, "blob.bin");
    writeFileSync(path, Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x42, 0x43]));
    const result = await read.execute("blob", { path });
    const text = resultText(result);
    expect(text).toContain("ABC");
    expect(text).toContain("\uFFFD");
  });

  it("reports a readable error when the file disappears before the read", async () => {
    const path = join(workspace, "gone.txt");
    await expect(read.execute("gone", { path })).rejects.toThrow(/ENOENT|no such file/i);
  });

  it("reports a readable error for a dangling symlink", async () => {
    const link = join(workspace, "dangling.txt");
    symlinkSync(join(workspace, "missing-target.txt"), link);
    await expect(read.execute("dangling", { path: link })).rejects.toThrow(/ENOENT|no such file/i);
  });
});
