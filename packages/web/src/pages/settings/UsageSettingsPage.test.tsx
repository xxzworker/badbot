// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { UsageRow } from "@pibot/protocol";
import { localDateString, daysAgoDateString } from "./usageSummary.js";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getUsage: vi.fn(),
    getModels: vi.fn(),
    getBots: vi.fn(),
    getTimezone: vi.fn(),
  },
}));

vi.mock("../../api/index.js", () => ({
  api: apiMock,
}));

import { UsageSettingsPage } from "./UsageSettingsPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getTimezone.mockResolvedValue({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, serverTime: Date.now() });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const today = localDateString();
const yesterday = daysAgoDateString(1);

function sampleRow(over: Partial<UsageRow>): UsageRow {
  return {
    date: today,
    botId: "assistant",
    model: "claude-3-7-sonnet",
    turns: 1,
    images: 0,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.05,
    ...over,
  };
}

describe("UsageSettingsPage", () => {
  it.each([
    { timezone: "Asia/Shanghai", serverTime: Date.UTC(2026, 9, 31, 23, 30), today: "2026-11-01", yesterday: "2026-10-31", monthTurns: "3" },
    { timezone: "America/Los_Angeles", serverTime: Date.UTC(2026, 10, 1, 0, 30), today: "2026-10-31", yesterday: "2026-10-30", monthTurns: "10" },
  ])("uses server calendar dates for totals and chart labels in $timezone", async ({ timezone, serverTime, today, yesterday, monthTurns }) => {
    vi.spyOn(Date, "now").mockReturnValue(serverTime);
    apiMock.getTimezone.mockResolvedValue({ timezone, serverTime });
    apiMock.getUsage.mockResolvedValue({ rows: [sampleRow({ date: today, turns: 3 }), sampleRow({ date: yesterday, turns: 7 })] });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });
    await act(async () => root.render(<UsageSettingsPage />));
    expect(container.querySelector(`.usage-days__bar[title^="今天 (${today})"]`)).not.toBeNull();
    expect(container.querySelector(`.usage-days__bar[title^="昨天 (${yesterday})"]`)).not.toBeNull();
    const select = async (label: string) => act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>(".ui-segmented__item")].find((button) => button.textContent === label)?.click();
    });
    await select("今天");
    expect(container.querySelector(".usage-card strong")?.textContent).toBe("3");
    expect(container.textContent).toContain("昨日 7 轮");
    await select("昨天");
    expect(container.querySelector(".usage-card strong")?.textContent).toBe("7");
    await select("本月");
    expect(container.querySelector(".usage-card strong")?.textContent).toBe(monthTurns);
    expect(container.textContent).not.toContain("生成图片");
  });

  it("shows a load error when the reporting timezone is unavailable", async () => {
    apiMock.getTimezone.mockRejectedValueOnce(new Error("无法加载时区"));
    apiMock.getUsage.mockResolvedValue({ rows: [] });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });
    await act(async () => root.render(<UsageSettingsPage />));
    expect(container.textContent).toContain("无法加载时区");
    expect(container.textContent).not.toContain("这段时间还没有用量");
  });

  it("renders with 5 period options and default to 7 days", async () => {
    const rows: UsageRow[] = [
      sampleRow({ date: today, turns: 4, inputTokens: 400, outputTokens: 200, costUsd: 0.2 }),
      sampleRow({ date: yesterday, turns: 6, inputTokens: 600, outputTokens: 300, costUsd: 0.3 }),
    ];
    apiMock.getUsage.mockResolvedValue({ days: 35, rows });
    apiMock.getModels.mockResolvedValue({ models: [{ id: "claude-3-7-sonnet", name: "Claude 3.7" }] });
    apiMock.getBots.mockResolvedValue({ bots: [{ id: "assistant", name: "研发助手" }] });

    await act(async () => {
      root.render(<UsageSettingsPage />);
    });

    // Check segmented options
    const segmentedButtons = Array.from(container.querySelectorAll(".ui-segmented__item"));
    expect(segmentedButtons.map((b) => b.textContent?.trim())).toEqual([
      "今天",
      "昨天",
      "近 7 天",
      "本月",
      "近 30 天",
    ]);

    // Active option should be "近 7 天" by default
    const activeBtn = container.querySelector(".ui-segmented__item.is-active");
    expect(activeBtn?.textContent?.trim()).toBe("近 7 天");

    // Both today and yesterday rows sum up to 10 turns
    expect(container.textContent).toContain("10");
  });

  it("filters to today when '今天' is selected and shows yesterday comparison", async () => {
    const rows: UsageRow[] = [
      sampleRow({ date: today, turns: 3, inputTokens: 300, outputTokens: 100, costUsd: 0.15 }),
      sampleRow({ date: yesterday, turns: 7, inputTokens: 700, outputTokens: 200, costUsd: 0.35 }),
    ];
    apiMock.getUsage.mockResolvedValue({ days: 35, rows });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });

    await act(async () => {
      root.render(<UsageSettingsPage />);
    });

    const todayButton = Array.from(container.querySelectorAll<HTMLButtonElement>(".ui-segmented__item")).find(
      (btn) => btn.textContent?.trim() === "今天",
    );
    expect(todayButton).toBeDefined();

    await act(async () => {
      todayButton?.click();
    });

    // Turns should only count today (3 turns), and display comparison with yesterday (7 turns)
    expect(container.textContent).toContain("3");
    expect(container.textContent).toContain("昨日 7 轮");
    expect(container.textContent).toContain("昨日 $0.35");
  });

  it("shows empty state when today has no usage", async () => {
    const rows: UsageRow[] = [
      sampleRow({ date: yesterday, turns: 5, inputTokens: 500, outputTokens: 100, costUsd: 0.2 }),
    ];
    apiMock.getUsage.mockResolvedValue({ days: 35, rows });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });

    await act(async () => {
      root.render(<UsageSettingsPage />);
    });

    const todayButton = Array.from(container.querySelectorAll<HTMLButtonElement>(".ui-segmented__item")).find(
      (btn) => btn.textContent?.trim() === "今天",
    );

    await act(async () => {
      todayButton?.click();
    });

    expect(container.textContent).toContain("今天还没有用量");
  });

  it("shows unpriced model hint when cost is 0 with token consumption", async () => {
    const rows: UsageRow[] = [
      sampleRow({ date: today, turns: 2, inputTokens: 500, costUsd: 0 }),
    ];
    apiMock.getUsage.mockResolvedValue({ days: 35, rows });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });

    await act(async () => {
      root.render(<UsageSettingsPage />);
    });

    expect(container.textContent).toContain("含未计价模型");
  });

  it("shows prompt cache savings when cache read tokens exist", async () => {
    const rows: UsageRow[] = [
      sampleRow({ date: today, turns: 2, inputTokens: 200, cacheReadTokens: 800, costUsd: 0.1 }),
    ];
    apiMock.getUsage.mockResolvedValue({ days: 35, rows });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });

    await act(async () => {
      root.render(<UsageSettingsPage />);
    });

    expect(container.textContent).toContain("节省 800");
  });

  it("shows picture-only usage without zero-token noise", async () => {
    apiMock.getUsage.mockResolvedValue({
      days: 35,
      rows: [sampleRow({ turns: 0, inputTokens: 0, outputTokens: 0, images: 12, costUsd: 0 })],
    });
    apiMock.getModels.mockResolvedValue({ models: [] });
    apiMock.getBots.mockResolvedValue({ bots: [] });

    await act(async () => root.render(<UsageSettingsPage />));

    expect(container.textContent).toContain("生图 12 张");
    expect(container.textContent).toContain("生成图片12 张");
    expect(container.textContent).not.toContain("输入 0 · 输出 0");
    expect(container.querySelector(".usage-card:nth-child(2) strong")?.textContent).toBe("—");
  });
});
