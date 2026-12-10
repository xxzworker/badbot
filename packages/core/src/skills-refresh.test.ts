import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkillsFromDir, type Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  SKILLS_IN_SYNC,
  SKILLS_UPDATE_CUSTOM_TYPE,
  createSkillsRefreshExtension,
} from "./skills-refresh.js";

type StartHandler = (
  event: { systemPromptOptions: { skills?: Skill[] } },
  context: { sessionManager: { buildContextEntries: () => readonly unknown[] } },
) => { message?: { customType?: string; content?: string; display?: boolean } } | undefined;

type CompactHandler = () => void;

function skill(name: string, description: string, filePath = `/skills/${name}/SKILL.md`): Skill {
  return {
    name,
    description,
    filePath,
    baseDir: `/skills/${name}`,
    sourceInfo: {} as Skill["sourceInfo"],
    disableModelInvocation: false,
  };
}

function setup(initial: Skill[], current: () => Skill[]) {
  const ext = createSkillsRefreshExtension(current);
  if (typeof ext === "function") throw new Error("expected a named extension");
  let onStart: StartHandler | undefined;
  let onCompact: CompactHandler | undefined;
  ext.factory({
    on: (event: string, handler: StartHandler | CompactHandler) => {
      if (event === "before_agent_start") onStart = handler as StartHandler;
      else if (event === "session_compact") onCompact = handler as CompactHandler;
    },
  } as never);
  const entries: unknown[] = [];
  const context = { sessionManager: { buildContextEntries: () => entries } };
  const run = (skills = [...initial]) => {
    const systemPromptOptions: { skills?: Skill[] } = { skills };
    const result = onStart?.({ systemPromptOptions }, context);
    if (result?.message?.content !== undefined) {
      entries.push({
        type: "custom_message",
        customType: result.message.customType,
        content: result.message.content,
      });
    }
    return { result, systemPromptOptions };
  };
  const compact = () => {
    entries.length = 0;
    onCompact?.();
  };
  return { run, compact };
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("skills refresh extension", () => {
  it("sends a hidden note listing added skills with description and path", () => {
    const base = [skill("a", "第一个")];
    let now = [...base];
    const harness = setup(base, () => now);
    expect(harness.run().result).toBeUndefined();

    now = [...base, skill("b", "第二个技能", "/ws/skills/b/SKILL.md")];
    const added = harness.run().result;
    expect(added?.message).toEqual({
      customType: SKILLS_UPDATE_CUSTOM_TYPE,
      content: "技能有变化，以这里为准：新增 b — 第二个技能（/ws/skills/b/SKILL.md）。",
      display: false,
    });
  });

  it("reports removed and re-described skills", () => {
    const base = [skill("a", "旧说明"), skill("b", "会被删")];
    let now = [...base];
    const harness = setup(base, () => now);

    now = [skill("a", "新说明", "/ws/skills/a/SKILL.md")];
    const content = harness.run().result?.message?.content ?? "";
    expect(content).toContain("改了 a 的说明 — 新说明（/ws/skills/a/SKILL.md）");
    expect(content).toContain("删除 b，别再用");
  });

  it("ignores body-only edits", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-skills-body-"));
    dirs.push(dir);
    mkdirSync(join(dir, "a"), { recursive: true });
    const file = join(dir, "a", "SKILL.md");
    writeFileSync(file, "---\nname: a\ndescription: 固定说明\n---\n\n第一版正文\n");
    const load = () => loadSkillsFromDir({ dir, source: "pibot" }).skills;
    const harness = setup(load(), load);

    expect(harness.run().result).toBeUndefined();
    writeFileSync(file, "---\nname: a\ndescription: 固定说明\n---\n\n改了正文很多内容\n");
    expect(harness.run().result).toBeUndefined();
  });

  it("does not duplicate identical notes", () => {
    const base = [skill("a", "第一个")];
    let now = [...base, skill("b", "第二个")];
    const harness = setup(base, () => now);

    expect(harness.run().result?.message?.content).toContain("新增 b");
    expect(harness.run().result).toBeUndefined();
  });

  it("announces SKILLS_IN_SYNC once when returning to the system prompt list", () => {
    const base = [skill("a", "第一个")];
    let now = [...base, skill("b", "第二个")];
    const harness = setup(base, () => now);

    expect(harness.run().result?.message?.content).toContain("新增 b");
    now = [...base];
    expect(harness.run().result?.message).toEqual({
      customType: SKILLS_UPDATE_CUSTOM_TYPE,
      content: SKILLS_IN_SYNC,
      display: false,
    });
    expect(harness.run().result).toBeUndefined();
  });

  it("replaces systemPromptOptions.skills after compaction and emits no note", () => {
    const base = [skill("a", "第一个")];
    let now = [...base, skill("b", "第二个")];
    const harness = setup(base, () => now);

    expect(harness.run().result?.message?.content).toContain("新增 b");
    harness.compact();
    const after = harness.run();
    expect(after.systemPromptOptions.skills).toEqual(now);
    expect(after.result).toBeUndefined();
  });
});
