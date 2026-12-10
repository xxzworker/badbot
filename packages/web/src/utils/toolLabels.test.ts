import { describe, it, expect } from "vitest";
import { PIBOT_TOOL_NAMES, type ToolCallView } from "@pibot/protocol";
import {
  PI_TOOL_LABELS,
  PIBOT_TOOL_LABELS,
  getToolLabel,
  getRunningToolLabel,
  formatProcessSummary,
  parseToolCallDetails,
  formatToolGroupSummary,
} from "./toolLabels.js";

const PI_BUILTINS = ["read", "write", "edit", "ls", "grep", "find", "bash"];

describe("toolLabels", () => {
  it("every pi built-in tool has a valid Chinese label", () => {
    for (const name of PI_BUILTINS) {
      expect(PI_TOOL_LABELS[name]).toBeDefined();
      const label = getToolLabel(name);
      expect(label).toBeTruthy();
      expect(label).not.toBe(name);
      // Contains Chinese characters
      expect(/[\u4e00-\u9fa5]/.test(label)).toBe(true);
    }
  });

  it("every PIBOT_TOOL_NAMES entry has a valid Chinese label", () => {
    for (const name of PIBOT_TOOL_NAMES) {
      expect(PIBOT_TOOL_LABELS[name]).toBeDefined();
      const label = getToolLabel(name);
      expect(label).toBeTruthy();
      expect(label).not.toBe(name);
      expect(/[\u4e00-\u9fa5]/.test(label)).toBe(true);
    }
  });

  it("resolves browser MCP tools to Chinese browser labels", () => {
    expect(getToolLabel("mcp__browser__open_url")).toBe("浏览器：打开网页");
    expect(getToolLabel("mcp__browser__click")).toBe("浏览器：点击");
    expect(getToolLabel("mcp__browser__type")).toBe("浏览器：输入");
    expect(getToolLabel("mcp__browser__screenshot")).toBe("浏览器：截图");
    expect(getToolLabel("mcp__browser__scroll")).toBe("浏览器：滚动");
  });

  it("resolves general MCP tools to the server name", () => {
    expect(getToolLabel("mcp__github__create_issue")).toBe("github");
    expect(getToolLabel("mcp__filesystem__read_file")).toBe("filesystem");
  });

  it("fallback tool names never expose raw english identifier without mapping", () => {
    expect(getToolLabel("unknown_custom_tool")).toBe("执行工具");
  });

  it("getRunningToolLabel produces calm Chinese progress status", () => {
    const bashTool: ToolCallView = {
      id: "1",
      botId: "b1",
      messageId: "m1",
      name: "bash",
      class: "activity",
      summary: "bash: pnpm test",
      status: "running",
      startedAt: Date.now(),
    };
    expect(getRunningToolLabel(bashTool)).toBe("正在操作电脑");

    const searchTool: ToolCallView = {
      id: "2",
      botId: "b1",
      messageId: "m1",
      name: "web_search",
      class: "activity",
      summary: "web_search: test query",
      status: "running",
      startedAt: Date.now(),
    };
    expect(getRunningToolLabel(searchTool)).toBe("正在搜索");
  });

  it("formatProcessSummary removes raw tool prefixes and produces clean text", () => {
    const tool: ToolCallView = {
      id: "1",
      botId: "b1",
      messageId: "m1",
      name: "read",
      class: "activity",
      summary: "read: package.json",
      status: "ok",
      startedAt: Date.now(),
    };
    expect(formatProcessSummary(tool)).toBe("读取文件: package.json");

    const browserTool: ToolCallView = {
      id: "2",
      botId: "b1",
      messageId: "m1",
      name: "mcp__browser__navigate",
      class: "activity",
      summary: "mcp__browser__navigate: https://example.com",
      status: "ok",
      startedAt: Date.now(),
    };
    expect(formatProcessSummary(browserTool)).toBe("浏览器：打开网页 (https://example.com)");
  });

  it("parseToolCallDetails extracts category, verb and target for developer inspection", () => {
    const bash: ToolCallView = {
      id: "1",
      botId: "b1",
      messageId: "m1",
      name: "bash",
      class: "activity",
      summary: "bash: git status -s",
      status: "ok",
      startedAt: 100,
    };
    expect(parseToolCallDetails(bash)).toEqual({
      category: "bash",
      categoryLabel: "终端",
      verb: "运行命令",
      target: "git status -s",
    });

    const edit: ToolCallView = {
      id: "2",
      botId: "b1",
      messageId: "m1",
      name: "edit",
      class: "deliverable",
      summary: "edit: src/App.tsx",
      status: "ok",
      startedAt: 200,
    };
    expect(parseToolCallDetails(edit)).toEqual({
      category: "edit",
      categoryLabel: "修改",
      verb: "修改文件",
      target: "src/App.tsx",
    });

    const search: ToolCallView = {
      id: "3",
      botId: "b1",
      messageId: "m1",
      name: "web_search",
      class: "activity",
      summary: 'web_search: "vitest coverage"',
      status: "ok",
      startedAt: 300,
    };
    expect(parseToolCallDetails(search)).toEqual({
      category: "search",
      categoryLabel: "搜索",
      verb: "联网搜索",
      target: "vitest coverage",
    });
  });

  describe("formatToolGroupSummary", () => {
    it("returns empty string for empty tools array", () => {
      expect(formatToolGroupSummary([])).toBe("");
    });

    it("formats 3 reads and 2 bash commands into single line summary", () => {
      const tools: ToolCallView[] = [
        { id: "1", botId: "b", messageId: "m", name: "read", class: "activity", status: "ok", summary: "read: a.ts", startedAt: 1 },
        { id: "2", botId: "b", messageId: "m", name: "read_file", class: "activity", status: "ok", summary: "read: b.ts", startedAt: 2 },
        { id: "3", botId: "b", messageId: "m", name: "read", class: "activity", status: "ok", summary: "read: c.ts", startedAt: 3 },
        { id: "4", botId: "b", messageId: "m", name: "bash", class: "activity", status: "ok", summary: "bash: ls", startedAt: 4 },
        { id: "5", botId: "b", messageId: "m", name: "bash", class: "activity", status: "ok", summary: "bash: pwd", startedAt: 5 },
      ];
      expect(formatToolGroupSummary(tools)).toBe("读了 3 个文件 · 跑了 2 条命令");
    });

    it("formats edit and bash tools correctly", () => {
      const tools: ToolCallView[] = [
        { id: "1", botId: "b", messageId: "m", name: "edit", class: "deliverable", status: "ok", summary: "edit: a.ts", startedAt: 1 },
        { id: "2", botId: "b", messageId: "m", name: "bash", class: "activity", status: "ok", summary: "bash: test", startedAt: 2 },
      ];
      expect(formatToolGroupSummary(tools)).toBe("改了 1 个文件 · 跑了 1 条命令");
    });

    it("formats search, write, image and web tools", () => {
      const tools: ToolCallView[] = [
        { id: "1", botId: "b", messageId: "m", name: "web_search", class: "activity", status: "ok", summary: "web_search", startedAt: 1 },
        { id: "2", botId: "b", messageId: "m", name: "write", class: "deliverable", status: "ok", summary: "write: out.txt", startedAt: 2 },
        { id: "3", botId: "b", messageId: "m", name: "generate_image", class: "deliverable", status: "ok", summary: "generate_image", startedAt: 3 },
      ];
      expect(formatToolGroupSummary(tools)).toBe("写了 1 个文件 · 搜了 1 次网页 · 生成了 1 张图片");
    });

    it("formats plan and memory tools", () => {
      const tools: ToolCallView[] = [
        { id: "1", botId: "b", messageId: "m", name: "update_plan", class: "deliverable", status: "ok", summary: "update_plan", startedAt: 1 },
      ];
      expect(formatToolGroupSummary(tools)).toBe("更新了计划");
    });
  });

  it("names the machine of an ssh step, and reads summaries from before it was named", () => {
    const ssh = (summary: string): ToolCallView => ({ id: "t", botId: "b", messageId: "m", name: "ssh", class: "activity", summary, status: "ok", startedAt: 1 });
    expect(parseToolCallDetails(ssh("ssh: [mac] pnpm test"))).toMatchObject({ categoryLabel: "mac", verb: "执行命令", target: "pnpm test" });
    expect(parseToolCallDetails(ssh("ssh: [mac] 读取 src/a.ts"))).toMatchObject({ categoryLabel: "mac", verb: "读取文件", target: "src/a.ts" });
    expect(parseToolCallDetails(ssh("ssh: uptime"))).toMatchObject({ categoryLabel: "远程", verb: "执行命令", target: "uptime" });
    expect(formatProcessSummary(ssh("ssh: [mac] pnpm test"))).toBe("在 mac 上执行命令: pnpm test");
  });
});

