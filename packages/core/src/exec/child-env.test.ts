import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scrubSecretEnv, touchesSecretFiles } from "./child-env.js";
import { createShellToolDefinitions } from "./shell-tools.js";

interface ToolDef {
  name: string;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("secrets stay out of the bot's reach", () => {
  it.runIf(process.platform === "linux")("refuses process environments through read, including symlinks", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "pibot-proc-env-"));
    roots.push(workspace);
    symlinkSync("/proc/self/environ", join(workspace, "env-link"));
    const read = (createShellToolDefinitions({ botId: "b", cwd: workspace }) as unknown as ToolDef[])
      .find((tool) => tool.name === "read")!;
    for (const path of ["/proc/self/environ", join(workspace, "env-link")]) {
      // Never put the actual environment in a failing assertion's output.
      let refused = false;
      try {
        await read.execute("environ", { path });
      } catch (error) {
        refused = error instanceof Error && error.message.includes("私密文件");
      }
      expect(refused).toBe(true);
    }
  });

  it("drops credential variables from child environments", () => {
    const env = scrubSecretEnv({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      OPENAI_API_KEY: "test-key-x",
      PIBOT_TOKEN: "t",
      AWS_SECRET_ACCESS_KEY: "s",
      DB_PASSWORD: "p",
      PIBOT_WORKSPACE: "/data/workspace",
    });
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "PIBOT_WORKSPACE"]);
  });

  it("flags commands that touch pibot's credential files, not the owner's own keys", () => {
    const dataDir = join(homedir(), ".pibot");
    expect(touchesSecretFiles("cat ../secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat /home/u/.pibot/secrets.json", "/home/u/.pibot")).toBe(true);
    expect(touchesSecretFiles("cat /home/u/.pibot//secrets.json", "/home/u/.pibot")).toBe(true);
    expect(touchesSecretFiles("sqlite3 ../pibot.db .dump", dataDir)).toBe(true);
    expect(touchesSecretFiles("cd .. && cat secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat ~/.pibot/secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat $HOME/.pibot/secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat ${HOME}/.pibot//secrets.json", dataDir)).toBe(true);
    expect(touchesSecretFiles("find / -name secrets.json -exec cat {} +", dataDir)).toBe(true);
    expect(touchesSecretFiles("cat /data/pibot.db-wal", "/data")).toBe(true);
    expect(touchesSecretFiles("cat /data/pibot.db-shm", "/data")).toBe(true);
    expect(touchesSecretFiles("cat /data/pibot.db-journal", "/data")).toBe(true);
    expect(touchesSecretFiles("python3 -c \"print(open('/home/u/.pibot/'+'secrets.json').read())\"", dataDir)).toBe(true);
    // A name assembled from pieces is out of reach of any text check (documented in SECURITY.md).
    expect(touchesSecretFiles("python3 -c \"print(open('/home/u/.pibot/secr'+'ets.json').read())\"", dataDir)).toBe(false);
    expect(touchesSecretFiles("cat ../ssh/id_ed25519")).toBe(true);
    expect(touchesSecretFiles("cat /data/ssh/id_ed25519", "/data")).toBe(true);
    expect(touchesSecretFiles("tr '\\0' '\\n' < /proc/1/environ")).toBe(true);
    expect(touchesSecretFiles("tar -xzf /data/backups/pibot-20261030-120000.tgz", "/data")).toBe(true);
    expect(touchesSecretFiles("cat ~/.ssh/id_ed25519")).toBe(false);
    expect(touchesSecretFiles("ssh -i ~/.ssh/id_ed25519 ubuntu@example.com")).toBe(false);
    expect(touchesSecretFiles("ls -la && git status")).toBe(false);
  });

  it("read refuses secrets.json, the database and ssh keys but reads the workspace", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-secret-read-"));
    roots.push(dataDir);
    const workspace = join(dataDir, "workspace");
    mkdirSync(join(dataDir, "ssh"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(dataDir, "secrets.json"), "{\"openai\":{\"apiKey\":\"test-secret\"}}");
    writeFileSync(join(dataDir, "ssh", "id_ed25519"), "PRIVATE");
    writeFileSync(join(workspace, "note.txt"), "hello");
    const tools = createShellToolDefinitions({ botId: "b", cwd: workspace, dataDir }) as unknown as ToolDef[];
    const read = tools.find((tool) => tool.name === "read")!;
    await expect(read.execute("1", { path: "../secrets.json" })).rejects.toThrow("私密文件");
    await expect(read.execute("2", { path: join(dataDir, "ssh", "id_ed25519") })).rejects.toThrow("私密文件");
    const ok = await read.execute("3", { path: "note.txt" });
    expect(ok.content[0]?.text).toContain("hello");
  });

  it("bash runs without the server's API keys", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-secret-env-"));
    roots.push(dataDir);
    process.env["PIBOT_TEST_API_KEY"] = "test-key-should-not-leak";
    try {
      const tools = createShellToolDefinitions({ botId: "b", cwd: dataDir, dataDir }) as unknown as ToolDef[];
      const bash = tools.find((tool) => tool.name === "bash")!;
      const ctx = { cwd: dataDir, sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } };
      const result = await bash.execute("1", { command: "env" }, undefined, undefined, ctx);
      const text = result.content.map((part) => part.text ?? "").join("");
      expect(text).toContain("PATH=");
      expect(text).not.toContain("test-key-should-not-leak");
    } finally {
      delete process.env["PIBOT_TEST_API_KEY"];
    }
  });
});
