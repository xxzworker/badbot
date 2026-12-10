import { describe, expect, it } from "vitest";
import {
  composeSubagentOutput,
  recordSubagentStep,
  SUBAGENT_STEPS_MAX_CHARS,
  SUBAGENT_STEPS_MAX_LINES,
  takeSubagentSteps,
} from "./subagent-steps.js";

describe("subagent steps", () => {
  it("hands the recorded steps over once", () => {
    recordSubagentStep("c1", "读 a.ts");
    recordSubagentStep("c1", "跑 pnpm test");
    expect(takeSubagentSteps("c1")).toEqual(["读 a.ts", "跑 pnpm test"]);
    expect(takeSubagentSteps("c1")).toEqual([]);
  });

  it("keeps one clipped line per step and ignores blanks", () => {
    recordSubagentStep("c2", "第一行\n第二行");
    recordSubagentStep("c2", "   ");
    recordSubagentStep("c2", "字".repeat(300));
    const [first, long] = takeSubagentSteps("c2");
    expect(first).toBe("第一行");
    expect(long?.endsWith("…")).toBe(true);
    expect(Array.from(long ?? "")).toHaveLength(161);
  });

  it("keeps only the newest lines of a long run", () => {
    for (let index = 0; index <= SUBAGENT_STEPS_MAX_LINES; index += 1) {
      recordSubagentStep("c3", `第 ${String(index)} 步`);
    }
    const steps = takeSubagentSteps("c3");
    expect(steps).toHaveLength(SUBAGENT_STEPS_MAX_LINES);
    expect(steps[0]).toBe("第 1 步");
  });

  it("leaves output untouched when nothing was recorded", () => {
    expect(composeSubagentOutput("结论", [])).toBe("结论");
    expect(composeSubagentOutput(undefined, [])).toBeUndefined();
  });

  it("puts the answer first, then the steps", () => {
    const text = composeSubagentOutput("结论在此", ["读 a.ts", "跑 pnpm test"]);
    expect(text).toBe("结论在此\n\n—— 子任务进展（2 步）——\n读 a.ts\n跑 pnpm test");
  });

  it("drops the oldest steps past the character cap and says so", () => {
    const lines = Array.from({ length: 20 }, (_, index) => `第 ${String(index)} 步 ${"字".repeat(100)}`);
    const text = composeSubagentOutput(undefined, lines) ?? "";
    expect(text.length).toBeLessThan(SUBAGENT_STEPS_MAX_CHARS + 200);
    expect(text).toContain("步略");
    expect(text).toContain("第 19 步");
    expect(text).not.toContain("第 0 步");
  });

  it("shows only the steps when the tool produced no text", () => {
    expect(composeSubagentOutput("", ["读 a.ts"])).toBe("—— 子任务进展（1 步）——\n读 a.ts");
  });
});
