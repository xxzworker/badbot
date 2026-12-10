import { describe, expect, it } from "vitest";
import type { PlanItem } from "@pibot/protocol";
import { createUpdatePlanTool } from "./update-plan.js";

describe("update_plan tool", () => {
  it("stores a valid plan with several in_progress items", async () => {
    let stored: PlanItem[] = [];
    const tool = createUpdatePlanTool({ setItems: (items) => { stored = items; } });
    const ok = await tool.execute(
      "c1",
      {
        items: [
          { id: "1", text: "a", status: "completed" },
          { id: "2", text: "b", status: "in_progress" },
          { id: "3", text: "c", status: "in_progress" },
        ],
        merge: false,
      },
      undefined,
      undefined,
      {} as never,
    );
    expect(stored).toHaveLength(3);
    expect(ok.content[0]).toMatchObject({ type: "text", text: "已更新计划（3 项）" });
  });

  it("clears the plan", async () => {
    let stored: PlanItem[] = [{ id: "1", text: "a", status: "pending" }];
    const tool = createUpdatePlanTool({ setItems: (items) => { stored = items; } });
    const ok = await tool.execute("c1", { items: [], merge: false }, undefined, undefined, {} as never);
    expect(stored).toEqual([]);
    expect(ok.content[0]).toMatchObject({ type: "text", text: "已清除计划" });
  });

  it("merges by id when merge is true", async () => {
    let stored: PlanItem[] = [
      { id: "a", text: "甲", status: "pending" },
      { id: "b", text: "乙", status: "in_progress" },
    ];
    const tool = createUpdatePlanTool({
      setItems: (items) => {
        stored = items;
      },
      getItems: () => stored,
    });
    const ok = await tool.execute(
      "c1",
      {
        items: [{ id: "b", text: "乙", status: "completed" }],
        merge: true,
      },
      undefined,
      undefined,
      {} as never,
    );
    expect(stored).toEqual([
      { id: "a", text: "甲", status: "pending" },
      { id: "b", text: "乙", status: "completed" },
    ]);
    expect(ok.content[0]).toMatchObject({ type: "text", text: "已更新计划（2 项）" });
  });
});
