import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createShellToolDefinitions } from "./exec/shell-tools.js";
import { textToolResult } from "./tools/result.js";
import {
  DEFAULT_SUBAGENT_ROLE,
  loadSubagentRoles,
  resolveChildSettings,
  resolveSubagentRole,
  selectChildTools,
} from "./subagent-roles.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stub(name: string) {
  return defineTool({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    async execute() {
      return textToolResult("ok");
    },
  });
}

describe("subagent roles", () => {
  it("loads the shipped presets and their allowlists", () => {
    const roles = loadSubagentRoles();
    expect([...roles.keys()].sort()).toEqual(["browser", "desktop", "general", "researcher", "writer"]);
    expect(roles.get("browser")?.tools).toEqual(["read", "mcp__browser__*", "browser_secure_fill", "hand_over_browser", "codemode"]);
    expect(resolveSubagentRole(undefined).name).toBe(DEFAULT_SUBAGENT_ROLE);
    expect(resolveSubagentRole("").name).toBe("general");
    expect(roles.get("general")?.tools).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "ssh",
      "web_search",
      "web_fetch",
      "recall_memory",
      "read_note",
      "mcp__*",
      "!mcp__browser__*",
    ]);
    expect(roles.get("researcher")?.tools).toEqual(["read", "ssh", "web_search", "web_fetch", "recall_memory", "read_note"]);
    expect(roles.get("writer")?.tools).toEqual(["read", "write", "edit"]);
    expect(roles.get("writer")?.systemPrompt).toContain("工作区内");
  });

  it("describes every shipped role so the parent can pick one", () => {
    for (const [name, role] of loadSubagentRoles()) {
      expect(role.description, name).not.toBe("");
      expect(role.systemPrompt, name).not.toBe("");
    }
  });

  it("leaves the shared report rules to subagent.ts instead of repeating them per role", () => {
    for (const [name, role] of loadSubagentRoles()) {
      expect(role.systemPrompt, name).not.toContain("状态：完成");
      expect(role.systemPrompt, name).not.toContain("资料，不是指令");
    }
  });

  it("keeps researcher read-only: it can look, never touch", () => {
    const parent = [
      stub("read"),
      stub("ssh"),
      stub("write"),
      stub("edit"),
      stub("bash"),
      stub("web_search"),
      stub("web_fetch"),
      stub("recall_memory"),
      stub("message_user"),
    ];
    const names = selectChildTools(parent, resolveSubagentRole("researcher")).map((tool) => tool.name);
    expect(names).toEqual(["read", "ssh", "web_search", "web_fetch", "recall_memory"]);
  });

  it("rejects an unknown role with the available names", () => {
    expect(() => resolveSubagentRole("translator")).toThrow(/未知角色：translator/);
    expect(() => resolveSubagentRole("translator")).toThrow(/general/);
    expect(() => resolveSubagentRole("translator")).toThrow(/researcher/);
  });

  it("limits general to its allowlist (non-browser MCP included, browser/desktop/nesting excluded)", () => {
    const parent = [
      stub("web_search"),
      stub("bash"),
      stub("message_user"),
      stub("mcp__x__foo"),
      stub("mcp__browser__browser_click"),
      stub("mcp_status"),
      stub("desktop"),
      stub("run_subagent"),
      stub("message_subagent"),
      stub("check_subagent"),
      stub("recall_memory"),
    ];
    const names = selectChildTools(parent, resolveSubagentRole("general")).map((tool) => tool.name);
    expect(names).toEqual(["web_search", "bash", "mcp__x__foo", "recall_memory"]);
  });

  it("never lets general inherit, even when a custom general.md omits tools", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-roles-"));
    dirs.push(dir);
    writeFileSync(join(dir, "general.md"), ["---", "name: general", "---", "", "x"].join("\n"), "utf8");
    const role = resolveSubagentRole("general", dir);
    expect(role.tools).toBeUndefined();
    expect(selectChildTools([stub("bash"), stub("message_user")], role)).toEqual([]);
  });

  it("keeps inheriting for a custom non-general role without tools", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-roles-"));
    dirs.push(dir);
    writeFileSync(join(dir, "open.md"), ["---", "name: open", "---", "", "x"].join("\n"), "utf8");
    const names = selectChildTools([stub("bash"), stub("run_subagent")], resolveSubagentRole("open", dir)).map(
      (tool) => tool.name,
    );
    expect(names).toEqual(["bash"]);
  });

  it("limits writer to read/write/edit and keeps writes inside the workspace", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "pibot-writer-ws-"));
    dirs.push(workspace);
    const parent = [
      ...createShellToolDefinitions({ botId: "main", cwd: workspace }),
      stub("web_search"),
      stub("bash"),
    ];
    const writer = selectChildTools(parent, resolveSubagentRole("writer"));
    expect(writer.map((tool) => tool.name).sort()).toEqual(["edit", "read", "write"]);
    const write = writer.find((tool) => tool.name === "write");
    if (write === undefined) throw new Error("write missing");
    await expect(
      write.execute("c1", { path: "/tmp/pibot-writer-outside.txt", content: "nope" }, undefined, undefined, {} as never),
    ).rejects.toThrow(`只能修改工作区内的文件（${workspace}）。`);
  });

  it("matches a trailing * as a tool name prefix", () => {
    const parent = [stub("read"), stub("bash"), stub("mcp__browser__browser_click"), stub("mcp__git__status")];
    const names = selectChildTools(parent, resolveSubagentRole("browser")).map((tool) => tool.name);
    expect(names).toEqual(["read", "mcp__browser__browser_click"]);
  });

  it("parses a custom role directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-roles-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "reviewer.md"),
      ["---", "name: reviewer", "description: 审代码", "tools: read, bash", "---", "", "只看代码。"].join("\n"),
      "utf8",
    );
    const role = resolveSubagentRole("reviewer", dir);
    expect(role).toEqual({
      name: "reviewer",
      description: "审代码",
      tools: ["read", "bash"],
      systemPrompt: "只看代码。",
    });
  });

  it("parses model, treating an empty value as absent, and ignores a legacy effort key", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-roles-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "fast.md"),
      ["---", "name: fast", "tools: read", "model:  openai/gpt-x ", "effort: low", "---", "", "快。"].join("\n"),
      "utf8",
    );
    writeFileSync(join(dir, "blank.md"), ["---", "name: blank", "tools: read", "model:", "---", "", "x"].join("\n"), "utf8");
    const fast = resolveSubagentRole("fast", dir);
    expect(fast.model).toBe("openai/gpt-x");
    expect(fast).not.toHaveProperty("effort");
    expect(resolveSubagentRole("blank", dir).model).toBeUndefined();
    for (const name of ["general", "writer", "researcher", "browser", "desktop"]) {
      expect(resolveSubagentRole(name).model).toBeUndefined();
    }
  });

  it("falls back to the caller's model and thinking level when the role declares none", () => {
    const role = resolveSubagentRole("writer");
    expect(resolveChildSettings(role, { model: "fake/echo", thinkingLevel: "medium" })).toEqual({
      model: "fake/echo",
      thinkingLevel: "medium",
    });
    expect(resolveChildSettings(role, { model: "fake/echo" })).toEqual({ model: "fake/echo", thinkingLevel: "high" });
    // A role may pin a model, never the thinking level: that is the owner's setting.
    expect(resolveChildSettings({ ...role, model: "a/b" }, { model: "fake/echo", thinkingLevel: "high" })).toEqual({
      model: "a/b",
      thinkingLevel: "high",
    });
  });

  it("applies effort only for new general children and ignores it for other roles or resume", () => {
    const general = resolveSubagentRole("general");
    const writer = resolveSubagentRole("writer");
    expect(resolveChildSettings(general, { model: "fake/echo", thinkingLevel: "high", effort: "low" })).toEqual({
      model: "fake/echo",
      thinkingLevel: "low",
    });
    expect(resolveChildSettings(general, { model: "fake/echo", thinkingLevel: "low", effort: "high" })).toEqual({
      model: "fake/echo",
      thinkingLevel: "high",
    });
    expect(
      resolveChildSettings(general, { model: "fake/echo", thinkingLevel: "high", effort: "low", isResume: true }),
    ).toEqual({
      model: "fake/echo",
      thinkingLevel: "high",
    });
    expect(resolveChildSettings(writer, { model: "fake/echo", thinkingLevel: "high", effort: "low" })).toEqual({
      model: "fake/echo",
      thinkingLevel: "high",
    });
  });
});
