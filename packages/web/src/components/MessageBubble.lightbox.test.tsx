// @vitest-environment jsdom
import React, { act } from "react";
import { expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import type { Attachment, ToolCallView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import { MessageBubble } from "./MessageBubble.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function imageTool(id: string): ToolCallView {
  return { id, botId: "bot-1", messageId: "msg-1", name: "generate_image", class: "card", summary: `生图：${id}`, status: "ok", startedAt: 1 };
}

it("flips through every picture of the reply, whichever card it was opened from", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  const picture = (url: string, call?: string): Attachment => ({
    kind: "image",
    url,
    ...(call === undefined ? {} : { generated: { toolCallId: call, prompt: call } }),
  });
  const attachments = [picture("/media/a1.png", "a"), picture("/media/a2.png", "a"), picture("/media/b1.png", "b"), picture("/media/shot.png")];
  const message: ChatMessage = { id: "msg-1", botId: "bot-1", role: "assistant", text: "", createdAt: 1, attachments };
  const open = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(<MessageBubble message={message} tools={[imageTool("a"), imageTool("b")]} isStreaming={false} onOpenLightbox={open} />));
    const second = host.querySelectorAll(".tool-image-card")[1]?.querySelector("button") as HTMLButtonElement;
    act(() => second.click());
    expect(open).toHaveBeenCalledWith("/media/b1.png", ["/media/a1.png", "/media/a2.png", "/media/b1.png", "/media/shot.png"], [
      attachments[0],
      attachments[1],
      attachments[2],
      attachments[3],
    ]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
