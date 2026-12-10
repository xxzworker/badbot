import type { McpServerView } from "@pibot/protocol";
import { describe, expect, it } from "vitest";
import { mcpStatus } from "./mcpStatus.js";

function server(patch: Partial<McpServerView>): McpServerView {
  return {
    name: "browser",
    command: "npx",
    args: [],
    envKeys: [],
    url: null,
    enabled: true,
    trusted: false,
    status: "ready",
    tools: [
      { name: "browser_navigate", description: "", readOnly: true },
      { name: "browser_click", description: "", readOnly: false },
    ],
    toolFilter: ["browser_navigate", "browser_click"],
    ...patch,
  };
}

describe("mcpStatus", () => {
  it("counts the whitelisted tools of a ready server", () => {
    expect(mcpStatus(server({}))).toEqual({ label: "就绪 · 启用 2 个工具", tone: "success" });
  });

  it("warns when the whitelist names tools the server no longer has", () => {
    expect(mcpStatus(server({ toolFilter: ["browser_navigate", "browser_click", "browser_type"] }))).toEqual({
      label: "就绪 · 白名单里 1 个工具已不存在：browser_type",
      tone: "warning",
    });
  });

  it("does not judge the whitelist before the server is up", () => {
    expect(mcpStatus(server({ status: "starting", tools: [], toolFilter: ["browser_type"] })).tone).toBe("warning");
    expect(mcpStatus(server({ status: "stopped", tools: [], toolFilter: ["browser_type"] })).label).toBe("未启动 · 启用 1 个工具");
  });
});
