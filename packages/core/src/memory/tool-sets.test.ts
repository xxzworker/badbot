import { describe, expect, it } from "vitest";
import { openDb } from "../store/db.js";
import { migrate } from "../store/migrations.js";
import {
  createChildMemoryTools,
  createParentMemoryTools,
  memoryPromptSections,
  memoryToolsFor,
} from "./tool-sets.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";

function names(tools: ReadonlyArray<{ name: string }>): string[] {
  return tools.map((tool) => tool.name).sort();
}

describe("memory tool sets", () => {
  it("gives the parent chat memory, recall_memory and read_note", () => {
    const db = openDb(":memory:");
    migrate(db);
    expect(names(createParentMemoryTools({ store: db, botId: "main", dataDir: NO_BODIES }))).toEqual([
      "memory",
      "read_note",
      "recall_memory",
    ]);
    db.close();
  });

  it("gives subagents the read-only ones: recall_memory and read_note", () => {
    const db = openDb(":memory:");
    migrate(db);
    expect(names(createChildMemoryTools({ store: db, botId: "main", dataDir: NO_BODIES }))).toEqual(["read_note", "recall_memory"]);
    db.close();
  });
});

describe("memory capability", () => {
  it("registers no memory tools for a bot with memory off", () => {
    const db = openDb(":memory:");
    migrate(db);
    expect(memoryToolsFor({ memory: false }, { store: db, botId: "main", dataDir: NO_BODIES }, "parent")).toEqual([]);
    expect(memoryToolsFor({ memory: false }, { store: db, botId: "main", dataDir: NO_BODIES }, "child")).toEqual([]);
    db.close();
  });

  it("registers the tools again when memory is on", () => {
    const db = openDb(":memory:");
    migrate(db);
    expect(names(memoryToolsFor({ memory: true }, { store: db, botId: "main", dataDir: NO_BODIES }, "parent"))).toEqual([
      "memory",
      "read_note",
      "recall_memory",
    ]);
    expect(names(memoryToolsFor({ memory: true }, { store: db, botId: "main", dataDir: NO_BODIES }, "child"))).toEqual([
      "read_note",
      "recall_memory",
    ]);
    db.close();
  });

  it("leaves the snapshot out of the prompt only while memory is off", () => {
    let renders = 0;
    const render = (): string => {
      renders += 1;
      return "## 长期记忆\n- [偏好] 回答简短";
    };
    expect(memoryPromptSections({ memory: false }, render)).toEqual([]);
    expect(renders).toBe(0);
    expect(memoryPromptSections({ memory: true }, render)).toEqual(["## 长期记忆\n- [偏好] 回答简短"]);
    expect(renders).toBe(1);
  });
});
