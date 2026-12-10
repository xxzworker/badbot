import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_SKILLS_DIR,
  SKILLS_PROMPT_SECTION,
  SKILL_DESCRIPTION_MAX,
  deleteSkill,
  listSkills,
  readSkillSelection,
  skillSelectionFilter,
  skillSelectionPath,
} from "./skills.js";

function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n步骤……\n`);
}

describe("skills", () => {
  it("lists skills by name, skips files without a description, and deletes a skill's directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-skills-"));
    writeSkill(dir, "nas-backup", "把相册备份到 NAS。主人说备份照片时用。");
    writeSkill(dir, "deploy-blog", "发布博客。");
    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "SKILL.md"), "---\nname: broken\n---\nno description\n");

    expect(listSkills(dir).map((skill) => [skill.name, skill.path])).toEqual([
      ["deploy-blog", join("deploy-blog", "SKILL.md")],
      ["nas-backup", join("nas-backup", "SKILL.md")],
    ]);

    expect(deleteSkill(dir, "nas-backup")).toBe(true);
    expect(existsSync(join(dir, "nas-backup"))).toBe(false);
    expect(deleteSkill(dir, "nas-backup")).toBe(false);
  });

  it("returns an empty list for a missing directory", () => {
    expect(listSkills(join(tmpdir(), "pibot-no-such-skills-dir"))).toEqual([]);
  });

  it("discovers a skill directory without reading or indexing its supporting files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pibot-skills-nested-"));
    writeSkill(dir, "nested-runbook", "带参考资料的运行手册。");
    mkdirSync(join(dir, "nested-runbook", "references"), { recursive: true });
    mkdirSync(join(dir, "nested-runbook", "assets"), { recursive: true });
    writeFileSync(join(dir, "nested-runbook", "references", "notes.md"), "只在需要时读取");
    writeFileSync(join(dir, "nested-runbook", "assets", "diagram.txt"), "asset");

    expect(listSkills(dir)).toEqual([
      expect.objectContaining({ name: "nested-runbook", path: join("nested-runbook", "SKILL.md") }),
    ]);
  });
});

describe("per-bot skill selection", () => {
  const skill = (name: string, dir: string): { name: string; filePath: string } => ({
    name,
    filePath: join(dir, name, "SKILL.md"),
  });

  it("has no selection until the bot gets its own skills.json", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-data-"));
    expect(readSkillSelection(dataDir, "main")).toBeUndefined();
    expect(skillSelectionFilter(undefined, BUILTIN_SKILLS_DIR)).toBeUndefined();
  });

  it("keeps built-ins and only the selected workspace skills", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-data-"));
    const file = skillSelectionPath(dataDir, "main");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(["deploy-blog", " ", 7, "deploy-blog"]));

    const selection = readSkillSelection(dataDir, "main");
    expect([...(selection ?? [])]).toEqual(["deploy-blog"]);

    const filter = skillSelectionFilter(selection, BUILTIN_SKILLS_DIR);
    expect(filter?.(skill("deploy-blog", "/workspace/skills"))).toBe(true);
    expect(filter?.(skill("nas-backup", "/workspace/skills"))).toBe(false);
    expect(filter?.(skill("routines", BUILTIN_SKILLS_DIR))).toBe(true);
  });

  it("falls back to the old behaviour when the file is not a name list", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-data-"));
    const file = skillSelectionPath(dataDir, "main");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{not json");
    expect(readSkillSelection(dataDir, "main")).toBeUndefined();
  });
});

describe("built-in skills", () => {
  it("ships only well-formed built-in skills", () => {
    const skills = listSkills(BUILTIN_SKILLS_DIR);
    expect(skills).toHaveLength(15);
    for (const skill of skills) {
      expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(skill.description.trim()).not.toBe("");
      expect(skill.path).toBe(join(skill.name, "SKILL.md"));
    }
  });

  it("keeps every built-in description short enough to stay cheap in the prompt", () => {
    for (const skill of listSkills(BUILTIN_SKILLS_DIR)) {
      expect(skill.description.length, `${skill.name} description is too long`).toBeLessThanOrEqual(
        SKILL_DESCRIPTION_MAX,
      );
      // One line only: a newline would break the one-line-per-skill catalog.
      expect(skill.description.trim().includes("\n"), `${skill.name} description has a line break`).toBe(false);
    }
  });

  it("ships coding-agents with a parseable frontmatter", () => {
    const skill = listSkills(BUILTIN_SKILLS_DIR).find((item) => item.name === "coding-agents");
    expect(skill?.description).toMatch(/Claude Code/);
    expect(skill?.description).toMatch(/Codex/);
  });

  it("guides coding helper follow-ups through steering or resume, not a fresh helper", () => {
    const text = readFileSync(join(BUILTIN_SKILLS_DIR, "coding-agents", "SKILL.md"), "utf8");
    expect(text).toContain("Reuse the existing background helper for the same workstream");
    expect(text).toContain('message_subagent({ id: "<job id>", text: "<new request>" })');
    expect(text).toContain('run_subagent({ resume: "<job id>", task: "<new request>", background: true })');
    expect(text).toContain("Repeat the original role if one was set");
    expect(text).toContain("new job id");
    expect(text).not.toContain("it cannot resume");
  });

  // The job's status is what tells the bot a run failed; trailing echoes must not turn a crash into success.
  it.each([["claude", 0], ["claude", 3], ["codex", 0], ["codex", 3]] as const)(
    "ends the %s job with the agent's own exit status (%i)",
    (agent, code) => {
      const text = readFileSync(join(BUILTIN_SKILLS_DIR, "coding-agents", "SKILL.md"), "utf8");
      const start = agent === "claude" ? "claude -p --session-id" : "codex exec --sandbox";
      const template = [...text.matchAll(/```sh\n(cat > [\s\S]*?)```/gu)].map((m) => m[1] ?? "").find((block) => block.includes(start));
      expect(template).toBeDefined();
      const home = mkdtempSync(join(tmpdir(), "pibot-coding-exit-"));
      try {
        const bin = join(home, "bin");
        mkdirSync(join(home, "agent-worktrees", "r-s"), { recursive: true });
        mkdirSync(bin);
        writeFileSync(join(bin, "claude"), `#!/bin/sh\necho '{"result":"fake result"}'\nexit ${code}\n`, { mode: 0o755 });
        writeFileSync(join(bin, "codex"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo "fake result" > "$2"; shift; done\nexit ${code}\n`, { mode: 0o755 });
        const command = (template ?? "").replaceAll("<repo>-<slug>", "r-s").replaceAll("<slug>", "s").replaceAll("<UUID>", "u").replaceAll("<PROMPT>", "fix it");
        const run = spawnSync("sh", ["-c", command], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env["PATH"] ?? ""}` }, encoding: "utf8" });
        expect(run.status).toBe(code);
        expect(run.stdout).toContain("[pibot:result]");
        expect(run.stdout).toContain("fake result");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("points the always-on skills prompt at skill-authoring", () => {
    expect(SKILLS_PROMPT_SECTION).toContain("skill-authoring");
  });

  it("is discovered by pi with an empty user skills dir", () => {
    const userDir = mkdtempSync(join(tmpdir(), "pibot-skills-empty-"));
    const { skills, diagnostics } = loadSkills({
      cwd: userDir,
      agentDir: userDir,
      skillPaths: [userDir, BUILTIN_SKILLS_DIR],
      includeDefaults: false,
    });
    expect(skills.map((skill) => skill.name)).toEqual([
      "agent-team",
      "coding-agents",
      "connect-service",
      "image-gen",
      "irreversible-actions",
      "learn-from-demonstration",
      "pibot-troubleshoot",
      "pibot-ui",
      "recent-changes",
      "routines",
      "sign-in",
      "skill-authoring",
      "source-control",
      "unblock-research",
      "web-research",
    ]);
    expect(diagnostics).toEqual([]);
  });

  it("lets a user skill of the same name win without an error", () => {
    const userDir = mkdtempSync(join(tmpdir(), "pibot-skills-clash-"));
    writeSkill(userDir, "coding-agents", "我自己的版本。");
    const { skills, diagnostics } = loadSkills({
      cwd: userDir,
      agentDir: userDir,
      skillPaths: [userDir, BUILTIN_SKILLS_DIR],
      includeDefaults: false,
    });
    const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill.description]));
    expect(byName["coding-agents"]).toBe("我自己的版本。");
    expect(byName["routines"]).toBeDefined();
    expect(diagnostics.every((diagnostic) => diagnostic.type !== "error")).toBe(true);
  });

  it("cannot be deleted through the workspace skills API", () => {
    const userDir = mkdtempSync(join(tmpdir(), "pibot-skills-delete-"));
    expect(deleteSkill(userDir, "coding-agents")).toBe(false);
    expect(listSkills(userDir)).toEqual([]);
  });
});
