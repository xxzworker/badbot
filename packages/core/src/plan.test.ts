import { describe, expect, it } from "vitest";
import { applyPlanItems, planMergeOf, planReminderText } from "./plan.js";

describe("applyPlanItems", () => {
  it("accepts a valid plan", () => {
    const result = applyPlanItems([
      { id: "1", text: "查日志", status: "completed" },
      { id: "2", text: "修 bug", status: "in_progress" },
      { id: "3", text: "发版", status: "pending" },
    ]);
    expect(result).toEqual({
      ok: true,
      items: [
        { id: "1", text: "查日志", status: "completed" },
        { id: "2", text: "修 bug", status: "in_progress" },
        { id: "3", text: "发版", status: "pending" },
      ],
    });
  });

  it("accepts several in_progress items", () => {
    const result = applyPlanItems([
      { id: "a", text: "甲", status: "in_progress" },
      { id: "b", text: "乙", status: "in_progress" },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.items).toHaveLength(2);
  });

  it("allows clearing the plan", () => {
    expect(applyPlanItems([])).toEqual({ ok: true, items: [] });
  });

  it("rejects malformed items", () => {
    expect(applyPlanItems("nope").ok).toBe(false);
    expect(applyPlanItems([{ text: "x", status: "maybe" }]).ok).toBe(false);
  });

  it("fills missing ids and maps done to completed", () => {
    expect(applyPlanItems([{ text: "查日志", status: "done" }])).toEqual({
      ok: true,
      items: [{ id: "1", text: "查日志", status: "completed" }],
    });
  });

  it("skips ids already used in the same batch when filling missing ones", () => {
    expect(
      applyPlanItems([
        { text: "先做", status: "pending" },
        { id: "1", text: "模型给的", status: "pending" },
      ]),
    ).toEqual({
      ok: true,
      items: [
        { id: "2", text: "先做", status: "pending" },
        { id: "1", text: "模型给的", status: "pending" },
      ],
    });
  });

  it("skips ids already on the current list", () => {
    const current = [{ id: "1", text: "旧", status: "pending" as const }];
    expect(applyPlanItems([{ text: "新", status: "pending" }], { current })).toEqual({
      ok: true,
      items: [{ id: "2", text: "新", status: "pending" }],
    });
  });

  it("skips current ids when merging items that lack ids", () => {
    const current = [{ id: "1", text: "甲", status: "pending" as const }];
    expect(
      applyPlanItems([{ text: "乙", status: "in_progress" }], { merge: true, current }),
    ).toEqual({
      ok: true,
      items: [
        { id: "1", text: "甲", status: "pending" },
        { id: "2", text: "乙", status: "in_progress" },
      ],
    });
  });

  it("replaces the whole list when merge is omitted", () => {
    const current = [{ id: "keep", text: "旧", status: "pending" as const }];
    expect(applyPlanItems([{ id: "new", text: "新", status: "pending" }], { current })).toEqual({
      ok: true,
      items: [{ id: "new", text: "新", status: "pending" }],
    });
  });

  it("merges by id and appends new items", () => {
    const current = [
      { id: "a", text: "甲", status: "pending" as const },
      { id: "b", text: "乙", status: "in_progress" as const },
    ];
    expect(
      applyPlanItems(
        [
          { id: "b", text: "乙", status: "completed" },
          { id: "c", text: "丙", status: "in_progress" },
        ],
        { merge: true, current },
      ),
    ).toEqual({
      ok: true,
      items: [
        { id: "a", text: "甲", status: "pending" },
        { id: "b", text: "乙", status: "completed" },
        { id: "c", text: "丙", status: "in_progress" },
      ],
    });
  });

  it("treats merge with an empty array as a no-op", () => {
    const current = [{ id: "a", text: "甲", status: "pending" as const }];
    expect(applyPlanItems([], { merge: true, current })).toEqual({ ok: true, items: current });
  });
});

describe("planReminderText", () => {
  it("renders a compact reminder", () => {
    const text = planReminderText([
      { id: "1", text: "已做", status: "completed" },
      { id: "2", text: "正在做", status: "in_progress" },
      { id: "3", text: "还没做", status: "pending" },
      { id: "4", text: "作废", status: "cancelled" },
    ]);
    expect(text).toContain("上下文刚压缩过");
    expect(text).toContain("✓ 已做");
    expect(text).toContain("● 正在做");
    expect(text).toContain("○ 还没做");
    expect(text).toContain("× 作废");
  });

  it("is empty when there is no plan", () => {
    expect(planReminderText([])).toBe("");
  });
});

describe("planMergeOf", () => {
  it("is true only when merge is boolean true", () => {
    expect(planMergeOf({ items: [], merge: true })).toBe(true);
    expect(planMergeOf({ items: [], merge: false })).toBe(false);
    expect(planMergeOf({ items: [] })).toBe(false);
  });
});
