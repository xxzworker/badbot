import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalCard } from "./ApprovalCard.js";
import type { ApprovalItem } from "../types.js";

describe("ApprovalCard", () => {
  const pendingItem: ApprovalItem = {
    approvalId: "appr-1",
    botId: "bot-1",
    command: "ldd ~/.cache/chromium/shell",
    reason: "检查二进制依赖库",
  };

  it("renders pending approval card with command, reason, and buttons", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard item={pendingItem} onRespond={vi.fn()} />
    );

    expect(html).toContain("需要你确认");
    expect(html).toContain("检查二进制依赖库");
    expect(html).toContain("ldd ~/.cache/chromium/shell");
    expect(html).toContain("允许");
    expect(html).toContain("拒绝");
  });

  it("renders resolved allow state collapsed into a single line", () => {
    const item: ApprovalItem = {
      ...pendingItem,
      resolvedDecision: "allow",
    };

    const html = renderToStaticMarkup(
      <ApprovalCard item={item} onRespond={vi.fn()} onDismiss={vi.fn()} />
    );

    expect(html).toContain("is-resolved");
    expect(html).toContain("is-allow");
    expect(html).toContain("已允许");
    expect(html).toContain("ldd ~/.cache/chromium/shell");
    expect(html).not.toContain("需要你确认");
    expect(html).toContain("关闭提示");
  });

  it("renders resolved deny state correctly", () => {
    const item: ApprovalItem = {
      ...pendingItem,
      resolvedDecision: "deny",
    };

    const html = renderToStaticMarkup(
      <ApprovalCard item={item} onRespond={vi.fn()} />
    );

    expect(html).toContain("is-resolved");
    expect(html).toContain("is-deny");
    expect(html).toContain("已拒绝");
  });

  it("renders resolved timeout state correctly", () => {
    const item: ApprovalItem = {
      ...pendingItem,
      resolvedDecision: "timeout",
    };

    const html = renderToStaticMarkup(
      <ApprovalCard item={item} onRespond={vi.fn()} />
    );

    expect(html).toContain("is-resolved");
    expect(html).toContain("is-timeout");
    expect(html).toContain("已过期");
  });

  it("renders resolved skipped state correctly", () => {
    const item: ApprovalItem = {
      ...pendingItem,
      resolvedDecision: "skipped",
    };

    const html = renderToStaticMarkup(
      <ApprovalCard item={item} onRespond={vi.fn()} />
    );

    expect(html).toContain("is-resolved");
    expect(html).toContain("已过期");
  });

  it("has approval-card class without extra inline spacing", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard item={pendingItem} onRespond={vi.fn()} />
    );
    expect(html).toContain('class="approval-card"');
  });
});
