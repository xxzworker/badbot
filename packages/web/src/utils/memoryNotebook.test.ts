import { describe, expect, it } from "vitest";
import { MEMORY_ENTRY_MAX_CHARS, type MemoryView } from "@pibot/protocol";
import { notebookText, planNotebook } from "./memoryNotebook.js";

function note(id: string, text: string): MemoryView {
  return { id, scope: "user", botId: null, text, kind: "note", createdAt: 1, updatedAt: 1 };
}

const notes = [note("a", "[偏好] 回答简短"), note("b", "叫我老陈"), note("c", "[偏好] 先给结论")];

describe("notebookText", () => {
  it("writes one heading per tag and one line per note, untagged notes under 其他", () => {
    expect(notebookText(notes)).toBe("## 偏好\n- 回答简短\n- 先给结论\n\n## 其他\n- 叫我老陈");
  });
});

describe("planNotebook", () => {
  it("changes nothing when the text is saved as it was opened", () => {
    expect(planNotebook(notes, notebookText(notes))).toEqual({ error: null, remove: [], add: [], chars: 22 });
  });

  it("keeps matching lines wherever they move, drops the missing ones and adds the new ones", () => {
    const plan = planNotebook(notes, "## 其他\n- 叫我老陈\n\n## 约定\n周五不开会\n## 偏好\n* 回答简短\n- 回答简短");
    expect(plan).toEqual({ error: null, remove: ["c"], add: ["[约定] 周五不开会"], chars: 4 + 9 + 10 });
  });

  it("files a line by its own tag, and lines above any heading under 其他", () => {
    expect(planNotebook([], "先写一条\n## 偏好\n- [人物] 老陈是主人").add).toEqual(["[其他] 先写一条", "[人物] 老陈是主人"]);
  });

  it("refuses an unknown heading and a line too long to store", () => {
    expect(planNotebook(notes, "## 角色\n- 林夏").error).toBe("第 1 行：小标题只能是 偏好、人物、项目、约定、其他");
    const long = `## 偏好\n- ${"😀".repeat(MEMORY_ENTRY_MAX_CHARS - 4)}`;
    expect(planNotebook([], long).error).toBe(`第 2 行太长了，一条最多 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`);
    // "[偏好] " is five characters of the budget; an emoji counts as one.
    expect(planNotebook([], `## 偏好\n- ${"😀".repeat(MEMORY_ENTRY_MAX_CHARS - 5)}`).chars).toBe(MEMORY_ENTRY_MAX_CHARS);
  });
});
