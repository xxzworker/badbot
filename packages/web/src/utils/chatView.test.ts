import { describe, expect, it } from "vitest";
import type { ToolCallView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import { activityText, chatRows, messageRowKey, runningTool, settledText } from "./chatView.js";

function msg(id: string, role: ChatMessage["role"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, botId: "main", role, text, createdAt: 0, ...extra };
}

function tool(name: string, summary: string, extra: Partial<ToolCallView> = {}): ToolCallView {
  return {
    id: `${name}-${summary}`,
    botId: "main",
    messageId: "a1",
    name,
    class: "activity",
    summary,
    status: "running",
    startedAt: 1,
    ...extra,
  };
}

describe("settledText", () => {
  it("keeps finished bubbles and holds back the one still being written", () => {
    expect(settledText("第一段。\n\n第二段写到一半")).toBe("第一段。");
    expect(settledText("只有一段")).toBe("");
    expect(settledText("开头\n\n```ts\nconst a = 1;")).toBe("开头");
    expect(settledText("开头\n\n```ts\nconst a = 1;\n\n")).toBe("开头");
    expect(settledText("第一段已经写完。\n\n")).toBe("第一段已经写完。");
  });

  it("holds back a trailing list because more items may join it", () => {
    expect(settledText("步骤：\n\n- 一\n\n- 二")).toBe("步骤：");
  });
});

describe("chatRows", () => {
  const messages = [msg("u1", "user", "关掉浏览器"), msg("a1", "assistant", "好的，我来关。"), msg("a2", "assistant", "")];
  const tools = new Map<string, ToolCallView[]>([
    ["a1", [tool("bash", "bash: pkill Chrome", { status: "ok" }), tool("write", "write: a.md", { class: "deliverable" }), tool("ask_user", "问你：选哪个", { class: "card", status: "ok" })]],
    ["a2", [tool("bash", "bash: ls", { messageId: "a2" })]],
  ]);

  it("debug shows every message and tool as it is", () => {
    const rows = chatRows(messages, tools, "a2", "debug");
    expect(rows.map((row) => row.message.id)).toEqual(["u1", "a1", "a2"]);
    expect(rows[1]?.tools).toHaveLength(3);
  });

  it("bot drops tool calls, diffs and tools-only replies but keeps card tools", () => {
    const rows = chatRows(messages, tools, null, "bot");
    expect(rows.map((row) => row.message.id)).toEqual(["u1", "a1"]);
    expect(rows[1]?.tools.map((t) => t.name)).toEqual(["ask_user"]);
  });

  it("bot shows an open secret or ask only as its card, and an answered one as one result row", () => {
    const calls = [
      tool("request_secret", "请求密钥：GITHUB_TOKEN", { messageId: "a4", class: "card" }),
      tool("ask_user", "问你：选哪个", { messageId: "a4", class: "card" }),
      tool("request_secret", "请求密钥：NPM_TOKEN", { messageId: "a4", class: "card", status: "ok", output: "已提供" }),
      tool("request_secret", "请求密钥：PYPI_TOKEN", { messageId: "a4", class: "card", status: "ok", output: "未提供" }),
      tool("ask_user", "问你：去哪", { messageId: "a4", class: "card", status: "ok" }),
    ];
    const open = new Map<string, ToolCallView[]>([["a4", calls]]);
    const rows = chatRows([msg("a4", "assistant", "要个令牌")], open, null, "bot");
    const kept = rows[0]?.tools ?? [];
    // Waiting: the card at the foot is the only place it shows, no duplicate tool row.
    expect(kept.some((t) => t.status === "running")).toBe(false);
    // Answered: one row per card, and a key request's row carries its outcome.
    expect(kept.map((t) => t.summary)).toEqual(["请求密钥：NPM_TOKEN", "请求密钥：PYPI_TOKEN", "问你：去哪"]);
    expect(kept.filter((t) => t.name === "request_secret").map((t) => t.output)).toEqual(["已提供", "未提供"]);
    // Debug still lists every call, the open ones included.
    const debug = chatRows([msg("a4", "assistant", "要个令牌")], open, null, "debug");
    expect(debug[0]?.tools.map((t) => t.summary)).toEqual(calls.map((t) => t.summary));
  });

  it("bot keeps a routine the bot set or changed, even on a tools-only reply, but not a read", () => {
    const routine = new Map<string, ToolCallView[]>([
      ["a3", [
        tool("update_routine", "定时任务 明天 09:00：看邮件", { messageId: "a3", status: "ok" }),
        tool("update_routine", "列出定时任务", { messageId: "a3", status: "ok" }),
        tool("update_routine", "改定时任务：看邮件", { messageId: "a3", status: "error" }),
      ]],
    ]);
    const rows = chatRows([msg("a3", "assistant", "")], routine, null, "bot");
    expect(rows.map((row) => row.tools.map((t) => t.summary))).toEqual([["定时任务 明天 09:00：看邮件"]]);
  });

  it("bot leaves an open question or key request to its card and keeps the settled ones", () => {
    const cards = new Map<string, ToolCallView[]>([
      ["a4", [
        tool("request_secret", "请求密钥：GITHUB_TOKEN", { messageId: "a4", class: "card" }),
        tool("ask_user", "问你：选哪个", { messageId: "a4", class: "card" }),
        tool("request_secret", "请求密钥：NPM_TOKEN", { messageId: "a4", class: "card", status: "ok", output: "已提供" }),
        tool("ask_user", "问你：去哪", { messageId: "a4", class: "card", status: "ok" }),
      ]],
    ]);
    const rows = chatRows([msg("a4", "assistant", "")], cards, null, "bot");
    expect(rows[0]?.tools.map((t) => t.summary)).toEqual(["请求密钥：NPM_TOKEN", "问你：去哪"]);
  });

  it("bot hides a reply that is only the silent marker", () => {
    const rows = chatRows([msg("a5", "assistant", "NO_REPLY"), msg("a6", "assistant", "**NO_REPLY**。"), msg("a7", "assistant", "好的")], new Map(), null, "bot");
    expect(rows.map((row) => row.message.id)).toEqual(["a7"]);
  });

  it("bot shows a streaming reply only bubble by finished bubble", () => {
    const streaming = [msg("a3", "assistant", "第一条。\n\n第二条还在")];
    expect(chatRows(streaming, new Map(), "a3", "bot")[0]?.message.text).toBe("第一条。");
    expect(chatRows([msg("a4", "assistant", "还在写")], new Map(), "a4", "bot")).toEqual([]);
    expect(chatRows(streaming, new Map(), null, "bot")[0]?.message.text).toBe("第一条。\n\n第二条还在");
  });

  it("bot keeps a reply that only carries an image", () => {
    const image = msg("a5", "assistant", "", { attachments: [{ kind: "image", url: "/m/1.png" }] });
    expect(chatRows([image], new Map(), null, "bot")).toHaveLength(1);
  });
});

describe("activityText", () => {
  it("names the step as a plain Chinese phrase and never shows the command or target", () => {
    expect(activityText(tool("bash", "bash: pkill Chrome"))).toBe("正在操作电脑…");
    expect(activityText(tool("web_fetch", "web_fetch: https://example.com/a/b"))).toBe("正在看网页…");
    expect(activityText(tool("mcp__browser__browser_navigate", "mcp__browser__browser_navigate: https://x.org/p"))).toBe(
      "正在打开网页…",
    );
    expect(activityText(tool("mcp__browser__browser_click", "mcp__browser__browser_click: e12"))).toBe("正在点网页…");
    expect(activityText(tool("memory", "记住：我喜欢简短回答"))).toBe("正在记下来…");
    expect(activityText(tool("mcp__docs__search", "mcp__docs__search: q"))).toBe("正在使用工具…");
    expect(activityText(tool("mystery", "mystery"))).toBe("正在处理…");
  });

  it("prefers a model-written intent and does not prefix 正在", () => {
    expect(activityText(tool("bash", "bash: pnpm test", { intent: "跑一遍测试" }))).toBe("跑一遍测试");
    expect(activityText(tool("mcp__docs__search", "mcp__docs__search: q", { intent: "查文档" }))).toBe("查文档");
    expect(activityText(tool("read", "read: a.ts", { intent: "看配置" }))).toBe("看配置");
  });

  it("picks the latest running tool", () => {
    const done = tool("read", "read: a", { status: "ok", startedAt: 9 });
    const older = tool("bash", "bash: one", { startedAt: 1 });
    const newer = tool("bash", "bash: two", { startedAt: 2 });
    expect(runningTool([done, older, newer])).toBe(newer);
    expect(runningTool([done])).toBeNull();
  });
});

describe("messageRowKey", () => {
  it("keeps the optimistic send and the server echo on the same row", () => {
    expect(messageRowKey({ id: "optimistic-1", clientId: "client-abc" })).toBe("client-abc");
    expect(messageRowKey({ id: "server-999", clientId: "client-abc" })).toBe("client-abc");
  });

  it("falls back to id when there is no clientId", () => {
    expect(messageRowKey({ id: "server-1" })).toBe("server-1");
  });
});
