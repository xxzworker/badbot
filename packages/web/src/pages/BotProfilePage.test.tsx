import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WakeupView } from "@pibot/protocol";

vi.mock("../api/index.js", () => ({ api: {} }));

import { BotProfilePage } from "./BotProfilePage.js";

const wakeup = (id: string, paused: boolean): WakeupView => ({
  id,
  botId: "main",
  at: 0,
  note: "n",
  createdAt: 0,
  paused,
});

describe("BotProfilePage", () => {
  it("is one identity card that edits the bot, then titled groups of rows", () => {
    const html = renderToStaticMarkup(
      <BotProfilePage botId="main" name="管家" subPage="" wakeups={[wakeup("a", false), wakeup("b", true)]} />,
    );
    // The identity card is the way into editing: no separate 编辑 pill.
    expect(html).toMatch(/<a[^>]*href="\/settings\/bots\/main"[^>]*class="bot-profile-card bot-profile-id"/);
    expect(html).toContain("编辑资料");
    const titles = [...html.matchAll(/class="bot-profile-group__title">([^<]+)</g)].map((m) => m[1]);
    expect(titles).toEqual(["内容", "自动化"]);
    // Only switched-on tasks count.
    expect(html).toContain("1 个开启");
  });

  it("shows no count when nothing is switched on", () => {
    const html = renderToStaticMarkup(<BotProfilePage botId="main" name="管家" subPage="" wakeups={[wakeup("b", true)]} />);
    expect(html).not.toContain("个开启");
  });
});
