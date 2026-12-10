// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MessageBubble } from "./MessageBubble.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import type { ChatMessage } from "../types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const message: ChatMessage = { id: "reply", botId: "bot-x", role: "assistant", text: "", createdAt: 1 };
const tools: [] = [];
const noop = () => {};
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

function render(text: string): void {
  act(() => root.render(
    <ErrorBoundary fallback={<p>渲染失败</p>}>
      <MessageBubble message={{ ...message, text }} tools={tools} isStreaming onOpenLightbox={noop} />
    </ErrorBoundary>,
  ));
}

it.each(["这次步骤用完了，请继续", "后台任务「测试」结束（成功）", "[JOB:done] 测试结束"])(
  "keeps rendering when streamed text becomes a notice: %s", (text) => {
    render("");
    render(text);
    expect(container.textContent).not.toContain("渲染失败");
    expect(container.querySelector(".turn-closing-row")).not.toBeNull();
    render("继续回复");
    expect(container.textContent).toContain("继续回复");
  },
);

it("shows a received receipt even when the message itself is unchanged", () => {
  const own: ChatMessage = { ...message, role: "user", text: "你好" };
  const renderReceipt = (receipt?: "received") => act(() => root.render(
    <MessageBubble message={own} tools={tools} isStreaming={false} onOpenLightbox={noop} {...(receipt ? { receipt } : {})} />,
  ));
  renderReceipt();
  expect(container.querySelector(".is-received")).toBeNull();
  renderReceipt("received");
  expect(container.querySelector(".is-received")?.textContent).toBe("已收到");
});
