import { describe, expect, it } from "vitest";
import { roomsPromptSection, teammatesPromptSection } from "../prompts.js";
import {
  applyVolatileSections,
  createMemoryRefreshExtension,
  createVolatilePromptExtension,
  MEMORY_REFRESH_MAX_CHANGES,
  type MemoryPromptRefresh,
  type MemoryRefreshEntry,
} from "./prompt-extension.js";

type Handler = (event: { systemPromptOptions: { appendSystemPrompt: string } }) => void;

type BeforeHandler = (
  event: unknown,
  context: { sessionManager: { buildContextEntries: () => readonly unknown[] } },
) => unknown;

describe("volatile prompt sections", () => {
  it("replaces the addendum with every current section, skipping empty ones", () => {
    const options = { appendSystemPrompt: "旧笔记" };
    applyVolatileSections(options, ["记忆：喜欢蓝", "", "队友：\n小明（id: ming）"]);
    expect(options.appendSystemPrompt).toBe("记忆：喜欢蓝\n\n队友：\n小明（id: ming）");
  });

  it("keeps the opening snapshot until a compaction, then re-reads it", () => {
    let current = "记忆：猫";
    const ext = createVolatilePromptExtension(() => [current]);
    if (typeof ext === "function") throw new Error("expected a named extension");
    const handlers = new Map<string, Handler>();
    ext.factory({
      on: (event: string, handler: Handler) => {
        handlers.set(event, handler);
      },
    } as never);
    const options = { appendSystemPrompt: "记忆：猫" };
    current = "记忆：狗";
    handlers.get("before_agent_start")?.({ systemPromptOptions: options });
    expect(options.appendSystemPrompt).toBe("记忆：猫");
    handlers.get("session_compact")?.({ systemPromptOptions: options });
    handlers.get("before_agent_start")?.({ systemPromptOptions: options });
    expect(options.appendSystemPrompt).toBe("记忆：狗");
  });

  it("keeps the teammate and room rosters next to the memory after a compaction", () => {
    let memory = "长期记忆\n- 喜欢猫";
    const sections = (): string[] => [
      memory,
      teammatesPromptSection("main", [
        { id: "main", name: "主助手" },
        { id: "writer", name: "写手", description: "写文章" },
      ]),
      roomsPromptSection([{ id: "r1", name: "周末计划" }]),
    ];
    const ext = createVolatilePromptExtension(sections);
    if (typeof ext === "function") throw new Error("expected a named extension");
    const handlers = new Map<string, Handler>();
    ext.factory({
      on: (event: string, handler: Handler) => {
        handlers.set(event, handler);
      },
    } as never);
    const options = { appendSystemPrompt: sections().join("\n\n") };
    memory = "长期记忆\n- 喜欢狗";
    handlers.get("session_compact")?.({ systemPromptOptions: options });
    handlers.get("before_agent_start")?.({ systemPromptOptions: options });
    expect(options.appendSystemPrompt).toContain("喜欢狗");
    expect(options.appendSystemPrompt).toContain("写手（id: writer）：写文章");
    expect(options.appendSystemPrompt).toContain("你所在的群聊：周末计划（id: r1）。");
  });

  it("adds one hidden note when an external memory revision changes", () => {
    let state: MemoryPromptRefresh = { revision: "v1", snapshot: "长期记忆\n- 喜欢猫", entries: [note("a", "喜欢猫")] };
    const before = refreshHandler(() => state);
    expect(before()).toBeUndefined();
    state = { revision: "v2", snapshot: "长期记忆\n- 喜欢狗", entries: [note("a", "喜欢狗")] };
    const result = before() as { message?: { customType?: string; content?: string; display?: boolean } };
    expect(result.message).toEqual({
      customType: "memory_refresh",
      content: `${LEAD}\n修改：\n- 关于用户·偏好：喜欢猫 → 关于用户·偏好：喜欢狗`,
      display: false,
    });
    expect(before()).toBeUndefined();
  });

  it("lists added, changed and removed notes, but not a journal that aged out", () => {
    let state: MemoryPromptRefresh = {
      revision: "v1",
      snapshot: "快照",
      entries: [note("a", "喜欢猫"), note("b", "住北京"), journal("j1", "11-01 搬家")],
    };
    const before = refreshHandler(() => state);
    state = {
      revision: "v2",
      snapshot: "快照",
      entries: [note("a", "喜欢狗"), note("c", "有只猫叫团子"), journal("j2", "11-15 看牙")],
    };
    const content = (before() as { message: { content: string } }).message.content;
    expect(content).toBe(
      [
        LEAD,
        "新增：",
        "- 关于用户·偏好：有只猫叫团子",
        "- 关于用户·日志：11-15 看牙",
        "修改：",
        "- 关于用户·偏好：喜欢猫 → 关于用户·偏好：喜欢狗",
        "删除：",
        "- 关于用户·偏好：住北京",
      ].join("\n"),
    );
    expect(content).not.toContain("搬家");
  });

  it("falls back to the full snapshot when too much changed", () => {
    let state: MemoryPromptRefresh = { revision: "v1", snapshot: "", entries: [] };
    const before = refreshHandler(() => state);
    const many = Array.from({ length: MEMORY_REFRESH_MAX_CHANGES + 1 }, (_, index) => note(`n${String(index)}`, `事实${String(index)}`));
    state = { revision: "v2", snapshot: "长期记忆\n- 全部", entries: many };
    expect((before() as { message: { content: string } }).message.content).toBe(`${LEAD}以下是最新的有限快照：\n长期记忆\n- 全部`);
  });

  it("says when every memory is gone, and stays quiet when nothing it shows changed", () => {
    let state: MemoryPromptRefresh = { revision: "v1", snapshot: "快照", entries: [note("a", "喜欢猫")] };
    const before = refreshHandler(() => state);
    // An old journal outside the shown window changed: new revision, same lines.
    state = { ...state, revision: "v2" };
    expect(before()).toBeUndefined();
    state = { revision: "v3", snapshot: "", entries: [] };
    expect((before() as { message: { content: string } }).message.content).toBe("长期记忆已更新：当前没有可注入的记忆。");
  });

  it("diffs against the snapshot re-read at the last compaction", () => {
    let state: MemoryPromptRefresh = { revision: "v1", snapshot: "快照", entries: [note("a", "喜欢猫")] };
    const handlers = new Map<string, BeforeHandler>();
    const ext = createMemoryRefreshExtension(() => state);
    if (typeof ext === "function") throw new Error("expected a named extension");
    ext.factory({ on: (event: string, handler: BeforeHandler) => handlers.set(event, handler) } as never);
    state = { revision: "v2", snapshot: "快照", entries: [note("a", "喜欢狗")] };
    handlers.get("session_compact")?.({}, context);
    expect(handlers.get("before_agent_start")?.({}, context)).toBeUndefined();
  });
});

const LEAD = "长期记忆有变化（可能是你自己、主人或别的助手改的）；与你记下的冲突时按较新的做，把旧的改掉。";
const context = { sessionManager: { buildContextEntries: () => [] as readonly unknown[] } };

function note(id: string, text: string): MemoryRefreshEntry {
  return { id, kind: "note", line: `关于用户·偏好：${text}` };
}

function journal(id: string, text: string): MemoryRefreshEntry {
  return { id, kind: "journal", line: `关于用户·日志：${text}` };
}

function refreshHandler(getState: () => MemoryPromptRefresh): () => unknown {
  const ext = createMemoryRefreshExtension(getState);
  if (typeof ext === "function") throw new Error("expected a named extension");
  const handlers = new Map<string, BeforeHandler>();
  ext.factory({ on: (event: string, handler: BeforeHandler) => handlers.set(event, handler) } as never);
  return () => handlers.get("before_agent_start")?.({}, context);
}
