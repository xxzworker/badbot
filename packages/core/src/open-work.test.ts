import { describe, expect, it } from "vitest";
import { renderOpenWork } from "./open-work.js";

describe("renderOpenWork", () => {
  it("is empty when nothing is open", () => {
    expect(renderOpenWork({ jobs: [], asks: [], now: 60_000 })).toBe("");
  });

  it("lists running jobs and unanswered asks, at most five short items", () => {
    const today = new Date(2026, 10, 3, 10, 32).getTime();
    const yesterday = new Date(2026, 10, 2, 23, 5).getTime();
    const input = {
      jobs: [
        { title: "编码任务", startedAt: today },
        { title: "非常长的后台任务标题需要裁切到三十个字以内才行", startedAt: today },
      ],
      asks: [
        { targetName: "Bob", createdAt: yesterday },
        { targetName: "Carol", createdAt: today },
        { targetName: "Dave", createdAt: today },
        { targetName: "Eve", createdAt: today },
      ],
    };
    const text = renderOpenWork({ ...input, now: today + 12 * 60_000 });
    expect(text.startsWith("进行中：")).toBe(true);
    expect(text).toContain("编码任务（10:32 起）");
    expect(text).toContain("等 Bob 回复（11月2日 23:05 起）");
    // The same open work reads the same a few minutes later, so the prompt cache holds.
    expect(renderOpenWork({ ...input, now: today + 30 * 60_000 })).toBe(text);
    // Six items, five shown: the clipped one is counted, not dropped silently.
    const [head, tail] = text.split("（还有");
    expect(tail).toBe(" 1 项）");
    const items = (head ?? "").slice("进行中：".length).split("；");
    expect(items).toHaveLength(5);
    expect(items.every((item) => item.length <= 30)).toBe(true);
  });

  it("does not count anything when every item fits", () => {
    const at = new Date(2026, 10, 3, 10, 32).getTime();
    expect(renderOpenWork({ jobs: [{ title: "编码任务", startedAt: at }], asks: [], now: at })).toBe(
      "进行中：编码任务（10:32 起）",
    );
  });
});
