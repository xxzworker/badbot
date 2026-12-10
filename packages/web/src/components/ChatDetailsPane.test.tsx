import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotView } from "@pibot/protocol";
import { ChatDetailsPane } from "./ChatDetailsPane.js";

describe("ChatDetailsPane", () => {
  const bot: BotView = {
    id: "bot-test",
    name: "管家",
    state: "idle",
    activeJobs: 0,
    context: { percent: 35, tokens: 3500, contextWindow: 10000 },
  };

  it("renders one front page with the bot, its status and the content rows", () => {
    const html = renderToStaticMarkup(
      <ChatDetailsPane
        bot={bot}
        presence={{ kind: "idle", since: Date.now() }}
        wakeups={[]}
        silentTurns={[]}
        onClose={vi.fn()}
        onToggleSilentHistory={vi.fn()}
      />,
    );

    expect(html).toContain("助手信息");
    expect(html).toContain("管家");
    // Same word as the chat header for an idle bot.
    expect(html).toContain("在线");
    expect(html).toContain("媒体与链接");
    expect(html).toContain("记忆");
    expect(html).toContain("定时任务");
    expect(html).toContain("编辑助手");
    // No filler text for a bot without a persona.
    expect(html).not.toContain("未额外设定");
  });
});
