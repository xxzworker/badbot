// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { BotThreadRow } from "./BotThreadRow.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps the quiet summary a dialog trigger with the full peer name", () => {
  const peerName = "负责架构调研和健壮性复核的助手";
  const onOpen = vi.fn();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <BotThreadRow
          thread={{
            id: "thread:reviewer:1",
            peerKey: "reviewer",
            peerName,
            items: [{ id: "1", speaker: "peer", text: "完整往来内容", createdAt: 1 }],
          }}
          onOpen={onOpen}
        />,
      );
    });
    const button = container.querySelector("button");
    expect(button?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(button?.getAttribute("aria-label")).toBe(`1 条消息往来：${peerName}`);
    expect(container.textContent).not.toContain("完整往来内容");
    act(() => button?.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
