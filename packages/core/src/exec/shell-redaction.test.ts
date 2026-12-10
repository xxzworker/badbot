import type { BashOperations, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { SshManager } from "../remote/ssh.js";
import { REDACTED_PRIVATE_KEY } from "../remote/output.js";
import { createShellToolDefinitions } from "./shell-tools.js";

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nSYNTHETIC_KEY_MATERIAL\n-----END OPENSSH PRIVATE KEY-----";

function tools(output: string, fail = false) {
  const operations: BashOperations = {
    exec: async (_command, _cwd, execution) => {
      // Even delimiters may arrive a byte at a time.
      for (const byte of Buffer.from(output)) execution.onData(Buffer.from([byte]));
      if (fail) throw new Error(output);
      return { exitCode: 0 };
    },
  };
  const ssh = {
    readOperations: () => ({ readFile: async () => Buffer.from(output), access: async () => undefined }),
    writeOperations: () => ({ mkdir: async () => undefined, writeFile: async () => undefined }),
    editOperations: () => ({ access: async () => undefined, readFile: async () => Buffer.from(output), writeFile: async () => undefined }),
    bashOperations: () => operations,
  } as unknown as SshManager;
  return createShellToolDefinitions({ botId: "main", cwd: "/work", machine: { id: "box", name: "测试机", dir: "/work", ssh } });
}

function run(tool: ToolDefinition | undefined, params: Record<string, unknown>, onUpdate?: Parameters<ToolDefinition["execute"]>[3]) {
  if (tool === undefined) throw new Error("tool not found");
  type Context = Parameters<ToolDefinition["execute"]>[4];
  return tool.execute("call", params, undefined, onUpdate, undefined as unknown as Context);
}

describe("bound-machine output redaction", () => {
  it("redacts read content before applying line offsets", async () => {
    const read = tools(`${KEY}\nafter`).find((tool) => tool.name === "read");
    expect(read).toBeDefined();
    const full = await run(read, { path: "key" });
    expect(JSON.stringify(full)).toContain(REDACTED_PRIVATE_KEY);
    expect(JSON.stringify(full)).not.toContain("SYNTHETIC_KEY_MATERIAL");
    const page = await run(read, { path: "key", offset: 2, limit: 1 });
    expect(JSON.stringify(page)).not.toContain("SYNTHETIC_KEY_MATERIAL");
  });

  it("redacts split PEM blocks in streamed, final and structured bash output", async () => {
    const bash = tools(`before\n${KEY}\nafter`).find((tool) => tool.name === "bash");
    const updates: string[] = [];
    const result = await run(bash, { command: "inspect" }, (update) => updates.push(JSON.stringify(update)));
    expect(JSON.stringify(result)).toContain(`before\\n${REDACTED_PRIVATE_KEY}\\nafter`);
    for (const text of [...updates, JSON.stringify(result)]) expect(text).not.toContain("SYNTHETIC_KEY_MATERIAL");
  });

  it("redacts command failure messages as well as streamed output", async () => {
    const bash = tools(KEY, true).find((tool) => tool.name === "bash");
    await expect(run(bash, { command: "inspect" })).rejects.toThrow(REDACTED_PRIVATE_KEY);
    await expect(run(bash, { command: "inspect" })).rejects.not.toThrow("SYNTHETIC_KEY_MATERIAL");
  });
});
