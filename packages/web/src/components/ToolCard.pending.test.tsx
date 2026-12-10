// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ToolCallView } from "@pibot/protocol";
import { ToolCard } from "./ToolCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("holds a place for each picture a running call asked for, in their shape, and counts the wait", () => {
  vi.useFakeTimers({ now: 10_000 });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const tool: ToolCallView = {
    id: "t1",
    botId: "b1",
    messageId: "m1",
    name: "generate_image",
    class: "card",
    summary: "生图：林夏春装",
    status: "running",
    startedAt: 10_000,
    pictures: { count: 3, aspect: "9:16" },
  };
  try {
    act(() => root.render(<ToolCard tool={tool} />));
    const boxes = [...host.querySelectorAll<HTMLElement>(".tool-image-placeholder")];
    expect(boxes).toHaveLength(3);
    expect(boxes[0]?.style.aspectRatio).toBe("9 / 16");
    expect(host.querySelector("figcaption")?.textContent).toBe("林夏春装");
    const label = () => host.querySelector(".tool-image-pending-label")?.textContent;
    expect(label()).toBe("生成中 · 0秒");
    act(() => vi.advanceTimersByTime(23_000));
    expect(label()).toBe("生成中 · 23秒");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
