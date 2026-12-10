import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SilentTurnHistory, silentTurnLine } from "./SilentTurnHistory.js";
import { chatReducer, initialChatState } from "../state/chatReducer.js";
import type { ChatAction } from "../types.js";

describe("SilentTurnHistory", () => {
  it("shows one short line per run, falling back to 正常 without a summary", () => {
    expect(silentTurnLine({ botId: "b", reason: "wakeup", at: 1, summary: { tools: 3, durationMs: 42_000, lastTool: "check_job" } })).toBe(
      "定时检查 · 3 个工具 · 42s",
    );
    expect(silentTurnLine({ botId: "b", reason: "job", at: 1, summary: { tools: 0, durationMs: 4_200 } })).toBe("后台任务 · 4s");
    expect(silentTurnLine({ botId: "b", reason: "wakeup", at: 1, summary: { tools: 1, durationMs: 185_000 } })).toBe(
      "定时检查 · 1 个工具 · 3m05s",
    );
    expect(silentTurnLine({ botId: "b", reason: "wakeup", at: 1 })).toBe("定时检查：正常");

    const html = renderToStaticMarkup(
      <SilentTurnHistory
        isOpen
        onToggle={() => undefined}
        items={[{ botId: "b", reason: "wakeup", at: 1, summary: { tools: 3, durationMs: 42_000, lastTool: "check_job" } }]}
      />,
    );
    expect(html).toContain("定时检查 · 3 个工具 · 42s");
    expect(html).toContain('title="最后调用：check_job"');
  });

  it("keeps the summary from the silent.turn event", () => {
    const state = chatReducer(initialChatState, {
      type: "silent.turn",
      botId: "b",
      reason: "wakeup",
      at: 5,
      summary: { tools: 2, durationMs: 1_000 },
    } as ChatAction);
    expect(state.silentTurns["b"]).toEqual([{ botId: "b", reason: "wakeup", at: 5, summary: { tools: 2, durationMs: 1_000 } }]);
  });
});
