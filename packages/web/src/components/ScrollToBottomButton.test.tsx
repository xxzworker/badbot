import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";

describe("ScrollToBottomButton", () => {
  it("renders with default label and icon when unreadCount is 0", () => {
    const html = renderToStaticMarkup(
      <ScrollToBottomButton onClick={vi.fn()} unreadCount={0} />
    );

    expect(html).toContain("chat-scroll-bottom-btn");
    expect(html).toContain('aria-label="回到底部"');
    expect(html).toContain('title="回到底部"');
    expect(html).not.toContain("chat-scroll-bottom-badge");
  });

  it("renders with badge and updated label when unreadCount > 0", () => {
    const html = renderToStaticMarkup(
      <ScrollToBottomButton onClick={vi.fn()} unreadCount={3} />
    );

    expect(html).toContain("chat-scroll-bottom-btn");
    expect(html).toContain('aria-label="回到底部 (3 条新消息)"');
    expect(html).toContain('title="回到底部 (3 条新消息)"');
    expect(html).toContain("chat-scroll-bottom-badge");
    expect(html).toContain(">3<");
  });

  it("renders '99+' when unreadCount exceeds 99", () => {
    const html = renderToStaticMarkup(
      <ScrollToBottomButton onClick={vi.fn()} unreadCount={120} />
    );

    expect(html).toContain(">99+<");
    expect(html).toContain('aria-label="回到底部 (120 条新消息)"');
  });
});
