import { describe, expect, it } from "vitest";
import type { McpServerView } from "@pibot/protocol";
import { formFromServer, switchInput, toInput } from "./mcpForm.js";

const server: McpServerView = {
  name: "github",
  command: "npx",
  args: ["-y", "github-mcp"],
  envKeys: ["GITHUB_TOKEN", "OTHER"],
  url: null,
  enabled: true,
  trusted: false,
  status: "ready",
  tools: [],
  toolFilter: ["search_code"],
};

describe("toInput", () => {
  it("preserves quoted, empty, and Windows-path arguments on an untouched edit", () => {
    const configured = { ...server, command: "C:\\Program Files\\node.exe", args: ["", "it's", 'say "hello"', "C:\\My Files\\server.js", "line\nbreak"] };
    expect(toInput(formFromServer(configured))).toMatchObject({ command: configured.command, args: configured.args });
  });
  it("sends neither stored env keys with blank values nor the whitelist on an untouched edit", () => {
    const input = toInput(formFromServer(server));
    expect(input).toEqual({ name: "github", enabled: true, trusted: false, command: "npx", args: ["-y", "github-mcp"] });
  });

  it("sends a typed value and names a removed row", () => {
    const form = formFromServer(server);
    form.env = [
      { key: "GITHUB_TOKEN", value: "ghp_new" },
      { key: "NEW", value: "" },
    ];
    const input = toInput(form);
    expect(input.env).toEqual({ GITHUB_TOKEN: "ghp_new" });
    expect(input.removeEnv).toEqual(["OTHER"]);
  });
});

describe("switchInput", () => {
  it("does not reparse the command or change arguments when toggling a server", () => {
    const configured = { ...server, args: ["", 'console.log("hello world")', "C:\\My Files\\server.js"] };
    expect(switchInput(configured, false)).toMatchObject({ command: configured.command, args: configured.args, enabled: false });
  });
  it("changes only enabled and carries the whitelist", () => {
    const off = switchInput(server, false);
    expect(off).toEqual({
      name: "github",
      enabled: false,
      trusted: false,
      command: "npx",
      args: ["-y", "github-mcp"],
      tools: ["search_code"],
    });
    expect(switchInput({ ...server, toolFilter: null }, true)).not.toHaveProperty("tools");
  });
});
