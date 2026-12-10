import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalGate } from "./gate.js";
import { createShellToolDefinitions, foregroundProblem, sleepSecondsInCommand } from "./shell-tools.js";

interface ToolDef {
  name: string;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd?: string },
  ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
}

describe("workspace write boundary (write & edit)", () => {
  let tempRoot: string;
  let workspace: string;
  let outsideDir: string;
  let writeTool: ToolDef;
  let editTool: ToolDef;
  let readTool: ToolDef;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "pibot-ws-boundary-test-"));
    workspace = join(tempRoot, "workspace");
    outsideDir = join(tempRoot, "outside");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const tools = createShellToolDefinitions({
      botId: "test-bot",
      cwd: workspace,
    }) as unknown as ToolDef[];

    writeTool = tools.find((t) => t.name === "write")!;
    editTool = tools.find((t) => t.name === "edit")!;
    readTool = tools.find((t) => t.name === "read")!;
    expect(writeTool).toBeDefined();
    expect(editTool).toBeDefined();
    expect(readTool).toBeDefined();
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("write tool", () => {
    it("allows relative path inside workspace", async () => {
      await writeTool.execute("call-1", {
        path: "hello.txt",
        content: "hello world",
      });

      const target = join(workspace, "hello.txt");
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf-8")).toBe("hello world");
    });

    it("allows relative path in existing subdirectory inside workspace", async () => {
      mkdirSync(join(workspace, "sub"), { recursive: true });
      await writeTool.execute("call-2", {
        path: "sub/inner.txt",
        content: "inner content",
      });

      const target = join(workspace, "sub", "inner.txt");
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf-8")).toBe("inner content");
    });

    it("allows new file in a new subdirectory inside workspace", async () => {
      await writeTool.execute("call-3", {
        path: "nested/deep/new.txt",
        content: "deeply created",
      });

      const target = join(workspace, "nested", "deep", "new.txt");
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf-8")).toBe("deeply created");
    });

    it("refuses absolute path outside workspace and leaves file untouched", async () => {
      const outsideFile = join(outsideDir, "secret.txt");
      writeFileSync(outsideFile, "original", "utf-8");

      await expect(
        writeTool.execute("call-4", {
          path: outsideFile,
          content: "hacked",
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(readFileSync(outsideFile, "utf-8")).toBe("original");
    });

    it("refuses non-existent absolute path outside workspace and does not create it", async () => {
      const nonExistentOutside = join(outsideDir, "brand-new.txt");

      await expect(
        writeTool.execute("call-5", {
          path: nonExistentOutside,
          content: "should not exist",
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(existsSync(nonExistentOutside)).toBe(false);
    });

    it("refuses ../x path and leaves target untouched", async () => {
      const outsideFile = join(tempRoot, "sibling.txt");
      writeFileSync(outsideFile, "untouched sibling", "utf-8");

      await expect(
        writeTool.execute("call-6", {
          path: "../sibling.txt",
          content: "attempt overwrite",
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(readFileSync(outsideFile, "utf-8")).toBe("untouched sibling");
    });

    it("refuses writing through a directory symlink pointing outside workspace", async () => {
      const outsideTarget = join(outsideDir, "target-dir");
      mkdirSync(outsideTarget, { recursive: true });
      const outsideSecret = join(outsideTarget, "secret.txt");
      writeFileSync(outsideSecret, "secret", "utf-8");

      const linkInWs = join(workspace, "out-link");
      symlinkSync(outsideTarget, linkInWs);

      await expect(
        writeTool.execute("call-7", {
          path: "out-link/secret.txt",
          content: "overwritten",
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(readFileSync(outsideSecret, "utf-8")).toBe("secret");
    });

    it("refuses writing through a broken symlink pointing outside workspace", async () => {
      const nonExistentOutside = join(outsideDir, "never-created.txt");
      const brokenLink = join(workspace, "broken-link");
      symlinkSync(nonExistentOutside, brokenLink);

      await expect(
        writeTool.execute("call-8", {
          path: "broken-link",
          content: "exploit",
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(existsSync(nonExistentOutside)).toBe(false);
    });
  });

  describe("edit tool", () => {
    it("allows editing an existing file inside workspace", async () => {
      const target = join(workspace, "doc.txt");
      writeFileSync(target, "line 1\nline 2\nline 3\n", "utf-8");

      await editTool.execute("edit-1", {
        path: "doc.txt",
        edits: [{ oldText: "line 2", newText: "line two" }],
      });

      expect(readFileSync(target, "utf-8")).toBe("line 1\nline two\nline 3\n");
    });

    it("refuses editing an absolute path outside workspace and leaves file untouched", async () => {
      const outsideFile = join(outsideDir, "outside-doc.txt");
      writeFileSync(outsideFile, "secret data\n", "utf-8");

      await expect(
        editTool.execute("edit-2", {
          path: outsideFile,
          edits: [{ oldText: "secret", newText: "public" }],
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(readFileSync(outsideFile, "utf-8")).toBe("secret data\n");
    });

    it("refuses editing with ../ path escaping workspace", async () => {
      const outsideFile = join(tempRoot, "parent-doc.txt");
      writeFileSync(outsideFile, "keep intact\n", "utf-8");

      await expect(
        editTool.execute("edit-3", {
          path: "../parent-doc.txt",
          edits: [{ oldText: "keep", newText: "destroy" }],
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(readFileSync(outsideFile, "utf-8")).toBe("keep intact\n");
    });

    it("refuses editing through a symlink pointing outside workspace", async () => {
      const outsideFile = join(outsideDir, "ext.txt");
      writeFileSync(outsideFile, "do not change\n", "utf-8");

      const linkInWs = join(workspace, "link-ext.txt");
      symlinkSync(outsideFile, linkInWs);

      await expect(
        editTool.execute("edit-4", {
          path: "link-ext.txt",
          edits: [{ oldText: "do not change", newText: "changed" }],
        }),
      ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);

      expect(readFileSync(outsideFile, "utf-8")).toBe("do not change\n");
    });

    it("allows editing through a symlink that points inside workspace", async () => {
      const realFile = join(workspace, "real.txt");
      writeFileSync(realFile, "alpha beta gamma\n", "utf-8");

      const internalLink = join(workspace, "internal-link.txt");
      symlinkSync(realFile, internalLink);

      await editTool.execute("edit-5", {
        path: "internal-link.txt",
        edits: [{ oldText: "beta", newText: "BETA" }],
      });

      expect(readFileSync(realFile, "utf-8")).toBe("alpha BETA gamma\n");
    });
  });

  describe("write/edit approval", () => {
    it("asks the gate before writing", async () => {
      const commands: string[] = [];
      const tools = createShellToolDefinitions({
        botId: "test-bot",
        cwd: workspace,
        approvalGate: {
          ensure: async (_botId: string, command: string) => {
            commands.push(command);
          },
        } as unknown as ApprovalGate,
      }) as unknown as ToolDef[];
      const gatedWrite = tools.find((tool) => tool.name === "write");
      expect(gatedWrite).toBeDefined();
      await gatedWrite?.execute("call-gate", { path: "ok.txt", content: "x" });
      expect(commands.some((command) => command.startsWith("write ") && command.includes("ok.txt"))).toBe(true);
      expect(readFileSync(join(workspace, "ok.txt"), "utf-8")).toBe("x");
    });
  });

  describe("read tool remains unrestricted", () => {
    it("can read files outside workspace", async () => {
      const outsideFile = join(outsideDir, "readable.txt");
      writeFileSync(outsideFile, "server content", "utf-8");

      const res = await readTool.execute("read-1", { path: outsideFile });
      expect(res.content[0]?.text).toContain("server content");
    });
  });
});

describe("bash background (Claude Code's run_in_background)", () => {
  function bashWith(started: Array<{ command: string; title: string }>): ToolDef {
    const tools = createShellToolDefinitions({
      botId: "test-bot",
      cwd: tmpdir(),
      startBackground: async (input) => {
        started.push(input);
        return "已在后台启动";
      },
    }) as unknown as ToolDef[];
    return tools.find((tool) => tool.name === "bash")!;
  }

  it("does not dispatch a background job from a stopped turn", async () => {
    const started: Array<{ command: string; title: string }> = [];
    const stopped = new AbortController();
    stopped.abort();
    await expect(bashWith(started).execute("stopped", { command: "echo work", background: true, title: "work" }, stopped.signal))
      .rejects.toThrow(/abort/i);
    expect(started).toEqual([]);
  });

  it("starts a background job instead of running in the foreground", async () => {
    const started: Array<{ command: string; title: string }> = [];
    const result = await bashWith(started).execute("c1", { command: "pnpm build", background: true, title: "构建" });
    expect(started).toEqual([{ command: "pnpm build", title: "构建" }]);
    expect(result.content[0]?.text).toBe("已在后台启动");
  });

  it("still runs a foreground command piped to tail", async () => {
    const bash = bashWith([]);
    const result = await bash.execute("c1", { command: "printf 'a\\nb\\n' | tail -1" });
    expect(result.content[0]?.text).toContain("b");
  });

  it("refuses to hide work behind & or nohup", async () => {
    const bash = bashWith([]);
    await expect(bash.execute("c1", { command: "npm run dev > dev.log 2>&1 &" })).rejects.toThrow("background: true");
    await expect(bash.execute("c2", { command: "nohup python train.py" })).rejects.toThrow("background: true");
  });

  it("lets a wait run in the foreground instead of handing it to the job runner", async () => {
    const started: Array<{ command: string; title: string }> = [];
    const result = await bashWith(started).execute("c1", { command: "sleep 1 && echo waited" });
    expect(started).toEqual([]);
    expect(result.content[0]?.text).toContain("waited");
  });

  it("still runs ordinary commands, short sleeps and quoted ampersands", async () => {
    const bash = bashWith([]);
    const result = await bash.execute("c1", { command: "sleep 1 && echo 'a & b' 2>&1 && true && echo ok" });
    expect(result.content[0]?.text).toContain("a & b");
  });

  it("has no background switch without a starter (helpers run in the foreground)", () => {
    const tools = createShellToolDefinitions({ botId: "test-bot", cwd: tmpdir() }) as unknown as Array<ToolDef & { description: string; parameters?: unknown }>;
    const bash = tools.find((tool) => tool.name === "bash");
    expect(bash?.description).not.toContain("background");
    expect(JSON.stringify(bash?.parameters)).toContain("不用动词开头，不加句号");
    expect(JSON.stringify(bash?.parameters)).not.toMatch(/"background"/);
  });

  it("keeps a foreground title off pi bash and still runs the command", async () => {
    const started: Array<{ command: string; title: string }> = [];
    const result = await bashWith(started).execute("c1", { command: "echo titled", title: "跑一遍测试" });
    expect(started).toEqual([]);
    expect(result.content[0]?.text).toContain("titled");
  });

  it("still runs a titled command when there is no background starter", async () => {
    const tools = createShellToolDefinitions({ botId: "test-bot", cwd: tmpdir() }) as unknown as ToolDef[];
    const bash = tools.find((tool) => tool.name === "bash")!;
    const result = await bash.execute("c1", { command: "echo hi", title: "打招呼" });
    expect(result.content[0]?.text).toContain("hi");
  });

  it("uses the model title as the background job title", async () => {
    const started: Array<{ command: string; title: string }> = [];
    await bashWith(started).execute("c1", { command: "pnpm test", background: true, title: "跑一遍测试" });
    expect(started).toEqual([{ command: "pnpm test", title: "跑一遍测试" }]);
  });

  it("refuses a background job with no title, since the raw command would be its only name", async () => {
    const started: Array<{ command: string; title: string }> = [];
    await expect(bashWith(started).execute("c1", { command: "pnpm test", background: true })).rejects.toThrow("title");
    expect(started).toEqual([]);
  });
});

describe("sleepSecondsInCommand", () => {
  it("reports the longest wait worth stretching the timeout for", () => {
    expect(sleepSecondsInCommand("sleep 240; echo checked")).toBe(240);
    expect(sleepSecondsInCommand("make && sleep 2m")).toBe(120);
    expect(sleepSecondsInCommand("until curl -sf localhost:3000; do sleep 2; done")).toBeUndefined();
    expect(sleepSecondsInCommand("sleep 1 && echo quick")).toBeUndefined();
    expect(sleepSecondsInCommand("echo 'sleep 999'")).toBeUndefined();
  });
});

describe("foregroundProblem", () => {
  it.each([
    "sudo nohup x", "sudo -u root /usr/bin/nohup x", "env A=1 setsid x",
    "timeout 5 nohup x", "timeout -s TERM 5s env A=1 nohup x", "A=1 nohup x",
    "nice -n 10 sudo -- nohup x", "command nohup x", "exec setsid x",
  ])("rejects prefixed detached commands: %s", (command) => {
    expect(foregroundProblem(command)).toBeDefined();
  });

  it("allows detachment words used as arguments and filenames", () => {
    for (const command of ["cat nohup.out", "rg disown script.sh", "echo nohup", "grep nohup log", "sudo grep nohup log", "env A=nohup grep setsid log", "timeout 5 grep nohup log"]) {
      expect(foregroundProblem(command), command).toBeUndefined();
    }
    for (const command of ["nohup sleep 30", "/usr/bin/setsid sleep 30", "true && disown"]) {
      expect(foregroundProblem(command), command).toBeDefined();
    }
  });
});
