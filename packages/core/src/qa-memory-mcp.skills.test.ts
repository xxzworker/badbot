import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSkillsForPrompt, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SKILLS_DIR,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  SKILL_PROMPT_DESCRIPTION_MAX,
  deleteSkill,
  isValidSkillName,
  listSkills,
  promptSkills,
} from "./skills.js";

/**
 * qa-memory-mcp: workspace skill files that are broken, duplicated, or numerous.
 * The prompt cost is measured the way pi actually pays it: `formatSkillsForPrompt`
 * prints name + description + location for every skill into every request.
 * Numbers are retained in the internal QA report.
 */

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pibot-skills-qa-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(dir: string, folder: string, frontmatter: string, body = "步骤……\n"): void {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, "SKILL.md"), frontmatter.includes("---") ? `${frontmatter}\n\n${body}` : frontmatter);
}

/**
 * Rough request cost: one token per CJK character, one per four other characters.
 * Good enough to compare skill shapes; it is not a tokenizer.
 */
function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.round(cjk + other / 4);
}

function promptFor(dir: string): string {
  return formatSkillsForPrompt(loadSkillsFromDir({ dir, source: "pibot" }).skills);
}

describe("skills: 坏文件格式", () => {
  it("skips a SKILL.md with broken YAML and keeps the good ones", () => {
    const dir = tempDir();
    writeSkill(dir, "good", "---\nname: good\ndescription: 备份照片到 NAS。\n---");
    // unclosed quote: the YAML parser fails on this file
    writeSkill(dir, "bad-yaml", "---\nname: bad-yaml\ndescription: \"未闭合的引号\n---");

    const names = listSkills(dir).map((skill) => skill.name);
    expect(names).toEqual(["good"]);
  });

  it("skips files without frontmatter, without a description, or with an empty description", () => {
    const dir = tempDir();
    writeSkill(dir, "plain-md", "just markdown, no frontmatter\n");
    writeSkill(dir, "no-description", "---\nname: no-description\n---");
    writeSkill(dir, "empty-description", "---\nname: empty-description\ndescription: \"   \"\n---");
    writeSkill(dir, "ok", "---\nname: ok\ndescription: 可以用。\n---");

    expect(listSkills(dir).map((skill) => skill.name)).toEqual(["ok"]);
  });

  it("keeps a spec-breaking name out of the prompt", () => {
    const dir = tempDir();
    writeSkill(dir, "bad-name", "---\nname: Bad Name\ndescription: 名字里有空格和大写。\n---");
    writeSkill(dir, "ok", "---\nname: ok\ndescription: 可以用。\n---");

    // Fixed (qf-mcp-skills issue 6): the owner still sees the skill in the list (removing it
    // would look like it vanished), but it never reaches <available_skills>.
    expect(listSkills(dir).map((skill) => skill.name)).toEqual(["Bad Name", "ok"]);
    const advertised = promptSkills(loadSkillsFromDir({ dir, source: "pibot" }).skills);
    expect(advertised.map((skill) => skill.name)).toEqual(["ok"]);
    expect(formatSkillsForPrompt(advertised)).not.toContain("Bad Name");
  });

  it("accepts the spec's edge cases and rejects the rest", () => {
    // Lowercase letters, digits, single hyphens, up to SKILL_NAME_MAX.
    for (const name of ["ok", "a1", "deploy-site", "a".repeat(SKILL_NAME_MAX)]) {
      expect(isValidSkillName(name)).toBe(true);
    }
    for (const name of ["", "Bad Name", "UPPER", "with_underscore", "-lead", "trail-", "double--hyphen", "a".repeat(SKILL_NAME_MAX + 1), "点"]) {
      expect(isValidSkillName(name)).toBe(false);
    }
  });

  it("cuts a description far beyond the prompt cap and says it was cut", () => {
    const dir = tempDir();
    const long = "长".repeat(SKILL_DESCRIPTION_MAX * 4);
    writeSkill(dir, "long", `---\nname: long\ndescription: ${long}\n---`);

    // Fixed (qf-mcp-skills issue 5): the workspace list keeps the full text (the owner wrote it),
    // the prompt gets a 200-character version ending in "…".
    expect(listSkills(dir)[0]?.description.length).toBe(SKILL_DESCRIPTION_MAX * 4);
    const advertised = promptSkills(loadSkillsFromDir({ dir, source: "pibot" }).skills);
    const description = advertised[0]?.description ?? "";
    expect(description.length).toBe(SKILL_PROMPT_DESCRIPTION_MAX);
    expect(description.endsWith("…")).toBe(true);
    expect(promptFor(dir)).toContain(long);
    expect(formatSkillsForPrompt(advertised)).not.toContain(long);
  });

  it("leaves a description at or below the cap alone", () => {
    const dir = tempDir();
    const exact = "字".repeat(SKILL_PROMPT_DESCRIPTION_MAX);
    writeSkill(dir, "exact", `---\nname: exact\ndescription: ${exact}\n---`);
    const advertised = promptSkills(loadSkillsFromDir({ dir, source: "pibot" }).skills);
    expect(advertised[0]?.description).toBe(exact);
  });

  it("keeps a skill whose name differs from its folder and deletes that folder", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "folder-name"));
    writeFileSync(
      join(dir, "folder-name", "SKILL.md"),
      "---\nname: declared-name\ndescription: 名字和文件夹不同。\n---\n",
    );

    expect(listSkills(dir).map((skill) => skill.path)).toEqual([join("folder-name", "SKILL.md")]);
    expect(deleteSkill(dir, "declared-name")).toBe(true);
    expect(listSkills(dir)).toEqual([]);
  });

  it("deletes a loose .md skill file without touching its neighbours", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "loose.md"), "---\nname: loose\ndescription: 根目录下的单文件技能。\n---\n");
    writeSkill(dir, "keeper", "---\nname: keeper\ndescription: 留着的。\n---");

    expect(listSkills(dir).map((skill) => skill.path)).toEqual([join("keeper", "SKILL.md"), "loose.md"]);
    expect(deleteSkill(dir, "loose")).toBe(true);
    expect(listSkills(dir).map((skill) => skill.name)).toEqual(["keeper"]);
  });

  it("refuses names that would escape the skills directory", () => {
    const dir = tempDir();
    writeSkill(dir, "keeper", "---\nname: keeper\ndescription: 留着的。\n---");
    for (const name of ["..", "../keeper", "keeper/../..", "/etc/passwd", ""]) {
      expect(deleteSkill(dir, name)).toBe(false);
    }
    expect(listSkills(dir).map((skill) => skill.name)).toEqual(["keeper"]);
  });
});

describe("skills: 名字重复", () => {
  it("keeps one skill when two folders declare the same name", () => {
    const dir = tempDir();
    writeSkill(dir, "alpha-folder", "---\nname: deploy\ndescription: 发布博客。\n---");
    writeSkill(dir, "beta-folder", "---\nname: deploy\ndescription: 另一个发布脚本。\n---");

    const listed = listSkills(dir);
    // Fixed (qf-mcp-skills issue 8): one name is one skill. Same layer: the first directory name
    // wins ("alpha-folder"), and the loser is only logged.
    expect(listed.map((skill) => skill.name)).toEqual(["deploy"]);
    expect(listed.map((skill) => skill.path)).toEqual([join("alpha-folder", "SKILL.md")]);

    // DELETE removes the row the owner is looking at, so the second press clears the other folder.
    expect(deleteSkill(dir, "deploy")).toBe(true);
    expect(listSkills(dir).map((skill) => skill.path)).toEqual([join("beta-folder", "SKILL.md")]);
    expect(deleteSkill(dir, "deploy")).toBe(true);
    expect(listSkills(dir)).toEqual([]);
  });

  it("logs the ignored duplicate once, not once per turn", () => {
    const dir = tempDir();
    writeSkill(dir, "alpha-folder", "---\nname: deploy\ndescription: 发布博客。\n---");
    writeSkill(dir, "beta-folder", "---\nname: deploy\ndescription: 另一个发布脚本。\n---");
    const warnings: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      listSkills(dir);
      listSkills(dir);
      expect(warnings.filter((line) => line.includes("duplicate skill name deploy"))).toHaveLength(1);
      expect(warnings.join("\n")).toContain("beta-folder");
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a builtin name visible when only the workspace folder was deleted", () => {
    const dir = tempDir();
    writeSkill(dir, "routines", "---\nname: routines\ndescription: 工作区里的同名技能。\n---");
    expect(listSkills(dir).map((skill) => skill.name)).toEqual(["routines"]);
    expect(deleteSkill(dir, "routines")).toBe(true);
    expect(listSkills(BUILTIN_SKILLS_DIR).map((skill) => skill.name)).toContain("routines");
  });
});

describe("skills: 描述长度上限", () => {
  it("measures 200 skills with descriptions above the cap, before and after the cut", () => {
    const dir = tempDir();
    for (let index = 0; index < 200; index += 1) {
      const name = `skill-${String(index).padStart(3, "0")}`;
      // 250 chars: just over the 200-char prompt cap, well under pi's own 1024-char hard limit.
      const description = `第 ${String(index)} 个技能：`.padEnd(SKILL_PROMPT_DESCRIPTION_MAX + 50, "做");
      writeSkill(dir, name, `---\nname: ${name}\ndescription: ${description}\n---`);
    }
    const raw = loadSkillsFromDir({ dir, source: "pibot" }).skills;
    const before = formatSkillsForPrompt(raw);
    const after = formatSkillsForPrompt(promptSkills(raw));
    console.log(
      `[qf-mcp-skills] 200 skills x ${String(SKILL_PROMPT_DESCRIPTION_MAX + 50)}-char descriptions: `
        + `before ${String(before.length)} chars ≈ ${String(estimateTokens(before))} tokens, `
        + `after ${String(after.length)} chars ≈ ${String(estimateTokens(after))} tokens`,
    );
    expect(after.length).toBeLessThan(before.length);
    expect(after.length).toBeGreaterThan(200 * 80);
  });

  it("measures 200 skills where a few descriptions are huge", () => {
    const dir = tempDir();
    for (let index = 0; index < 200; index += 1) {
      const name = `skill-${String(index).padStart(3, "0")}`;
      const description = `第 ${String(index)} 个技能：` + "长".repeat(SKILL_DESCRIPTION_MAX * 4);
      writeSkill(dir, name, `---\nname: ${name}\ndescription: ${description}\n---`);
    }
    const raw = loadSkillsFromDir({ dir, source: "pibot" }).skills;
    const before = formatSkillsForPrompt(raw);
    const after = formatSkillsForPrompt(promptSkills(raw));
    console.log(
      `[qf-mcp-skills] 200 skills x ${String(SKILL_DESCRIPTION_MAX * 4)}-char descriptions: `
        + `before ${String(before.length)} chars ≈ ${String(estimateTokens(before))} tokens, `
        + `after ${String(after.length)} chars ≈ ${String(estimateTokens(after))} tokens`,
    );
    // Every one of the 200 descriptions is cut to 200 chars, so the block shrinks by ~57%.
    expect(after.length).toBeLessThan(before.length * 0.7);
  });
});

describe("skills: 200 个技能时的提示词长度", () => {
  it("measures the per-request cost of 200 workspace skills", () => {
    const dir = tempDir();
    for (let index = 0; index < 200; index += 1) {
      // A realistic shape: 名字 + 一句话说明（接近但不超过 120 字）+ 一个绝对路径。
      const name = `skill-${String(index).padStart(3, "0")}`;
      const description = `第 ${String(index)} 个技能：把 ${name} 这类任务按固定步骤做完，改配置、跑测试、写报告、发给主人确认。`;
      writeSkill(dir, name, `---\nname: ${name}\ndescription: ${description}\n---`);
    }

    const startedAt = performance.now();
    const listed = listSkills(dir);
    const listMs = performance.now() - startedAt;
    const prompt = promptFor(dir);
    const clippedPrompt = formatSkillsForPrompt(
      promptSkills(loadSkillsFromDir({ dir, source: "pibot" }).skills),
    );

    const builtinPrompt = promptFor(BUILTIN_SKILLS_DIR);
    const builtinCount = listSkills(BUILTIN_SKILLS_DIR).length;

    // Recorded in the report; keep the console line so a future run can be compared.
    console.log(
      `[qf-mcp-skills] 200 skills x ~50-char descriptions: before ${String(prompt.length)} chars ≈ ${String(estimateTokens(prompt))} tokens, `
        + `after ${String(clippedPrompt.length)} chars ≈ ${String(estimateTokens(clippedPrompt))} tokens; `
        + `${String(builtinCount)} builtins: ${String(builtinPrompt.length)} chars ≈ ${String(estimateTokens(builtinPrompt))} tokens; `
        + `per skill ${String(Math.round(prompt.length / 200))} chars; listSkills ${listMs.toFixed(1)}ms`,
    );
    // Descriptions in this shape are under the cap, so the cut changes nothing.
    expect(clippedPrompt).toBe(prompt);

    expect(listed).toHaveLength(200);
    // ~5 lines per skill in pi's <available_skills> block. 60k chars is the "this is getting
    // expensive" line the report argues about (≈17k tokens in every request).
    expect(prompt.length).toBeLessThanOrEqual(60_000);
    expect(prompt.length).toBeGreaterThan(200 * 80);
    expect(listMs).toBeLessThan(2_000);
  });
});
