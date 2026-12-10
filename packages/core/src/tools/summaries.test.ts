import { describe, expect, it } from "vitest";
import { summarizePibotTool } from "./summaries.js";

describe("summarizePibotTool", () => {
  it("formats plan and wakeup cards in Chinese", () => {
    expect(summarizePibotTool("update_plan", { items: [{}, {}] })).toBe("更新计划：2 项");
    expect(
      summarizePibotTool("update_routine", {
        action: "create",
        at: "2026-10-29 09:00",
        prompt: "检查部署",
      }),
    ).toBe("定时任务 2026-10-29 09:00：检查部署");
    expect(summarizePibotTool("update_routine", { action: "delete", id: "abcdefghij" })).toBe(
      "删除定时任务 abcdefgh",
    );
    expect(summarizePibotTool("update_routine", { action: "list" })).toBe("列出定时任务");
    expect(summarizePibotTool("bash", { command: "ls" })).toBeUndefined();
  });
  it("summarises memory and search calls in Chinese", () => {
    expect(summarizePibotTool("memory", { action: "add", text: "叫我老陈" })).toBe("记住：叫我老陈");
    expect(summarizePibotTool("memory", { action: "replace", text: "回答要短", old_text: "回答" })).toBe("更新记忆：回答要短");
    expect(summarizePibotTool("memory", { action: "remove", old_text: "老陈" })).toBe("忘掉：老陈");
    expect(summarizePibotTool("session_search", { query: "开会" })).toBe("搜索聊天记录：开会");
  });
  it("summarises web and image tools in Chinese", () => {
    expect(summarizePibotTool("web_search", { query: "今日头条" })).toBe("搜索：今日头条");
    expect(summarizePibotTool("web_fetch", { url: "https://example.com/docs/a" })).toBe(
      "读取网页：example.com/docs/a",
    );
    expect(summarizePibotTool("mcp_status", { action: "status" })).toBe("查看 MCP 状态");
    expect(summarizePibotTool("mcp_status", { action: "restart", name: "docs" })).toBe("重启 MCP：docs");
    expect(summarizePibotTool("generate_image", { prompt: "一只猫" })).toBe("生图：一只猫");
  });
  it("summarises run_subagent with the first line of the task", () => {
    expect(summarizePibotTool("run_subagent", { task: "查一下明天北京的天气" })).toBe(
      "子任务：查一下明天北京的天气",
    );
    expect(summarizePibotTool("run_subagent", { task: "第一行\n第二行" })).toBe("子任务：第一行");
    expect(summarizePibotTool("run_subagent", {})).toBe("子任务");
    expect(summarizePibotTool("message_subagent", { text: "改成查上海\n第二行" })).toBe(
      "给子任务加一句：改成查上海",
    );
    expect(summarizePibotTool("message_subagent", {})).toBe("给子任务加一句");
  });
  it("summarises message_room with the room and text", () => {
    expect(summarizePibotTool("message_room", { room: "协作", text: "群里见" })).toBe("发到群聊 协作：群里见");
    expect(summarizePibotTool("message_room", { text: "群里见" })).toBe("发到群聊：群里见");
    expect(summarizePibotTool("message_room", {})).toBe("发到群聊");
  });
  it("summarises ask_user with the question", () => {
    expect(summarizePibotTool("ask_user", { question: "用哪个模型？", options: ["快的", "强的"] })).toBe(
      "问你：用哪个模型？",
    );
    expect(summarizePibotTool("ask_user", {})).toBe("问你");
  });

  it("names the machine of an ssh call, then the command or the file", () => {
    expect(summarizePibotTool("ssh", { host: "mac", command: "pnpm test\nmore" })).toBe("ssh: [mac] pnpm test");
    expect(summarizePibotTool("ssh", { host: "mac", action: "read", path: "src/a.ts" })).toBe("ssh: [mac] 读取 src/a.ts");
    expect(summarizePibotTool("ssh", { host: "mac", action: "upload", localPath: "/api/v1/media/x.png", path: "x.png" })).toBe("ssh: [mac] 上传 /api/v1/media/x.png");
  });
});

