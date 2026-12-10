import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotView, MemoryListResult } from "@pibot/protocol";
import { MemorySection } from "./MemorySection.js";

const bots: BotView[] = [
  { id: "main", name: "小助手", state: "idle", activeJobs: 0 },
  { id: "work", name: "工作助手", state: "idle", activeJobs: 0 },
];

const data: MemoryListResult = {
  memories: [
    {
      id: "j1",
      scope: "user",
      botId: null,
      text: "和老陈敲定了发布计划",
      createdAt: new Date(2026, 10, 6, 12).getTime(),
      updatedAt: new Date(2026, 10, 6, 12).getTime(),
      kind: "journal",
      authorBotId: "work",
    },
    {
      id: "j2",
      scope: "bot",
      botId: "main",
      text: "整理完日志功能",
      createdAt: new Date(2026, 10, 5, 9).getTime(),
      updatedAt: new Date(2026, 10, 5, 9).getTime(),
      kind: "journal",
      authorBotId: null,
    },
    {
      id: "n1",
      scope: "user",
      botId: null,
      text: "[偏好] 回答简洁",
      createdAt: new Date(2026, 10, 1, 9).getTime(),
      updatedAt: new Date(2026, 10, 1, 9).getTime(),
      kind: "note",
      authorBotId: null,
    },
    {
      id: "n2",
      scope: "bot",
      botId: "main",
      text: "[项目] 负责每周的发布说明",
      createdAt: new Date(2026, 10, 2, 9).getTime(),
      updatedAt: new Date(2026, 10, 2, 9).getTime(),
      kind: "note",
    },
  ],
  usage: { userChars: 9, userMax: 1500, botChars: { main: 15 }, botMax: 2500 },
};

function render(props: Partial<React.ComponentProps<typeof MemorySection>> = {}): string {
  return renderToStaticMarkup(<MemorySection bots={bots} initialData={data} initialLoading={false} {...props} />);
}

describe("MemorySection", () => {
  it.each([undefined, "constructor", "toString", "__proto__"])("shows zero for empty usage of prototype-named bots on page %s", (botId) => {
    const specialBots = ["constructor", "toString", "__proto__"].map((id): BotView => ({ id, name: id, state: "idle", activeJobs: 0 }));
    const markup = render({ botId, bots: specialBots, initialData: { ...data, memories: [], usage: { ...data.usage, botChars: {} } } });
    expect(markup).not.toContain("function");
    expect(markup).not.toContain("[object Object]");
    expect(markup).not.toContain("NaN");
    expect(markup.match(/0 \/ 2,500 字/g)).toHaveLength(botId === undefined ? 3 : 1);
  });

  it("preserves numeric usage for a bot named constructor", () => {
    const markup = render({ botId: "constructor", initialData: { ...data, usage: { ...data.usage, botChars: { ["constructor"]: 42 } } } });
    expect(markup).toContain("42 / 2,500 字");
  });

  it("reads each notebook as a document: tag headings over plain lines", () => {
    const markup = render({ botId: "main" });
    expect(markup).toContain("关于你");
    expect(markup).toContain('<h3 class="memory-doc__heading">偏好</h3><ul><li>回答简洁</li></ul>');
    expect(markup).toContain("小助手");
    expect(markup).toContain('<h3 class="memory-doc__heading">项目</h3><ul><li>负责每周的发布说明</li></ul>');
    expect(markup).not.toContain("[偏好]");
    expect(markup.match(/>编辑</g)).toHaveLength(2);
  });

  it("folds each notebook's journal under it, by day, with who wrote a shared entry", () => {
    const markup = render({ botId: "main" });
    const [user, bot] = markup.split("小助手");
    expect(user).toContain("<summary>日志 · 1 条</summary>");
    expect(user).toContain("2026-11-06");
    expect(user).toContain("和老陈敲定了发布计划");
    expect(user).toContain("（工作助手记下）");
    expect(bot).toContain("2026-11-05");
    expect(bot).toContain("整理完日志功能");
    expect(markup.match(/aria-label="删除这条日志"/g)).toHaveLength(2);
  });

  it("lists every bot on the settings page, an empty one with one quiet line", () => {
    const markup = render({ initialData: { ...data, memories: data.memories.filter((row) => row.scope === "bot") } });
    expect(markup).toContain("助手了解到你的偏好和背景后会记在这里。");
    expect(markup).toContain("工作助手");
    expect(markup).toContain("还没有记下什么。");
  });
});
