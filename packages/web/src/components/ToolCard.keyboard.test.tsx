// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Attachment, ToolCallView } from "@pibot/protocol";
import { ToolCard } from "./ToolCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("opens the fallback generate_image thumbnail with Enter and Space", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  const tool: ToolCallView = {
    id: "t1",
    botId: "b1",
    messageId: "m1",
    name: "generate_image",
    class: "card",
    summary: "生图：猫",
    status: "error",
    startedAt: 1,
  };
  const attachments: Attachment[] = [{ kind: "image", url: "/media/a.png", name: "a.png" }];
  try {
    act(() => root.render(<ToolCard tool={tool} attachments={attachments} onOpenLightbox={open} />));
    const thumb = host.querySelector(".tool-card-thumbnail") as HTMLElement;
    act(() => {
      thumb.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      thumb.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith("/media/a.png", ["/media/a.png"], attachments);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
