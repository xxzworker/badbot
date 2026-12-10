import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlanItem } from "@pibot/protocol";
import { PlanCard } from "./PlanCard.js";

const items: PlanItem[] = [
  { id: "1", text: "查日志", status: "completed" },
  { id: "2", text: "修 bug", status: "in_progress" },
  { id: "3", text: "写测试", status: "pending" },
];

describe("PlanCard", () => {
  const data = new Map<string, string>();
  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    });
  });
  afterEach(() => {
    data.clear();
    vi.unstubAllGlobals();
  });

  it("hides a plan with fewer than 3 steps", () => {
    expect(renderToStaticMarkup(<PlanCard items={items.slice(0, 2)} />)).toBe("");
  });

  it("shows the plan with a close button", () => {
    const html = renderToStaticMarkup(<PlanCard items={items} />);
    expect(html).toContain("计划 1/3");
    expect(html).toContain("关闭计划");
  });

  it("stays closed for the same plan and shows again when it changes", () => {
    localStorage.setItem("pibot.planDismissed", JSON.stringify(items));
    expect(renderToStaticMarkup(<PlanCard items={items} />)).toBe("");
    const next: PlanItem[] = [
      { id: "1", text: "查日志", status: "completed" },
      { id: "2", text: "修 bug", status: "completed" },
      { id: "3", text: "写测试", status: "completed" },
    ];
    expect(renderToStaticMarkup(<PlanCard items={next} />)).toContain("计划 3/3");
  });

  it("shows several in_progress items and does not count cancelled as done", () => {
    const mixed: PlanItem[] = [
      { id: "a", text: "并行甲", status: "in_progress" },
      { id: "b", text: "并行乙", status: "in_progress" },
      { id: "c", text: "已取消", status: "cancelled" },
    ];
    const html = renderToStaticMarkup(<PlanCard items={mixed} />);
    expect(html).toContain("计划 0/3");
    expect(html).toContain("并行甲");
  });
});
