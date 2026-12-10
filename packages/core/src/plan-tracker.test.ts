import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { PLAN_REMINDER_CUSTOM_TYPE, PLAN_STALE_USER_TURNS } from "./plan.js";
import { createPlanTracker } from "./plan-tracker.js";

describe("createPlanTracker", () => {
  it("applies update_plan tool calls, closes finished plans, and clears stale plans", () => {
    const emitted: ServerEvent[] = [];
    let clock = 100;
    const tracker = createPlanTracker({
      botId: "bot-1",
      now: () => clock,
      emit: (events) => emitted.push(...events),
      session: {},
    });

    tracker.handleEvent({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "update_plan",
      args: { items: [{ text: "Step A", status: "in_progress" }] },
    });
    tracker.handleEvent({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "update_plan",
      result: {},
      isError: false,
    });

    expect(tracker.getPlan()).toEqual([{ id: "1", text: "Step A", status: "in_progress" }]);
    expect(emitted).toEqual([
      {
        type: "plan.update",
        botId: "bot-1",
        items: [{ id: "1", text: "Step A", status: "in_progress" }],
        updatedAt: 100,
      },
    ]);

    // Stale turns clear the open plan after PLAN_STALE_USER_TURNS owner messages.
    clock = 200;
    for (let i = 0; i < PLAN_STALE_USER_TURNS - 1; i += 1) {
      tracker.countOwnerTurn();
      expect(tracker.getPlan()).toHaveLength(1);
    }
    tracker.countOwnerTurn();
    expect(tracker.getPlan()).toEqual([]);
    expect(emitted.at(-1)).toEqual({ type: "plan.update", botId: "bot-1", items: [], updatedAt: 200 });
  });

  it("reminds once per unchanged in-progress plan and formats compaction reminder", () => {
    const sendCustomMessage = vi.fn().mockResolvedValue(undefined);
    const tracker = createPlanTracker({
      botId: "bot-1",
      initialPlan: [{ id: "1", text: "Deploy", status: "in_progress" }],
      now: () => 1,
      emit: () => undefined,
      session: { sendCustomMessage },
    });

    expect(tracker.compactionReminder()).toContain("Deploy");
    tracker.remindUnfinishedPlan();
    tracker.remindUnfinishedPlan();
    expect(sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(sendCustomMessage).toHaveBeenCalledWith(
      {
        customType: PLAN_REMINDER_CUSTOM_TYPE,
        content: expect.stringContaining("Deploy"),
        display: false,
      },
      { triggerTurn: false },
    );
  });
});
