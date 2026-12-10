import { readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkillsFromDir, type Skill } from "@earendil-works/pi-coding-agent";
import { botStateDir } from "./paths.js";

/**
 * Skills shipped with pibot (`packages/core/skills/<name>/SKILL.md`). Advertised to every shell bot next to
 * the workspace skills, never listed or deleted through the workspace API.
 */
export const BUILTIN_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

/**
 * Longest description a skill may ship with. pi puts every skill's name, description and file path in
 * the prompt, so a long description is a per-request cost for every bot that has skills. Bodies are
 * free until read; descriptions are not.
 */
export const SKILL_DESCRIPTION_MAX = 120;

/**
 * Longest description pibot prints per skill. Meant as advice for authors, and the hard cut for the
 * prompt: 200 characters is already ~50 tokens per skill per request, and 200 skills are a real
 * install. Bodies stay free because they are only read when a task matches.
 */
export const SKILL_PROMPT_DESCRIPTION_MAX = 200;
const SKILL_PROMPT_TRIM_MARK = "…";

/**
 * Skills the bots write for themselves: `<workspace>/skills/<name>/SKILL.md` (Agent Skills format).
 * pi lists name + description in the prompt and the bot reads the file only when a task matches,
 * so a skill costs one line until it is used. No index, no embeddings.
 */
export const SKILLS_PROMPT_SECTION =
  "技能：多步骤、以后还会重复的做法，先读 skill-authoring，决定写成或改哪个技能；任务和已有技能对得上时先读那个技能。";

/**
 * The Agent Skills spec rule for a skill name, mirrored from pi's loader, which only warns when a
 * name breaks it (lowercase letters, digits and hyphens; at most 64; no edge or double hyphen).
 */
export const SKILL_NAME_MAX = 64;
const SKILL_NAME_RE = /^[a-z0-9-]+$/;

export function isValidSkillName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= SKILL_NAME_MAX &&
    SKILL_NAME_RE.test(name) &&
    !name.startsWith("-") &&
    !name.endsWith("-") &&
    !name.includes("--")
  );
}

/** Cut at the cap and say so: a description that just stops reads as complete. */
export function clipSkillDescription(description: string): string {
  if (description.length <= SKILL_PROMPT_DESCRIPTION_MAX) return description;
  return `${description.slice(0, SKILL_PROMPT_DESCRIPTION_MAX - 1).trimEnd()}${SKILL_PROMPT_TRIM_MARK}`;
}

/**
 * Builds the skill list pi prints into `<available_skills>`. A name that breaks the spec still loads
 * (pi warns and continues), so it is dropped here and logged instead of being advertised; a
 * description over the prompt cap is cut instead of eating the whole request budget.
 */
export function promptSkills(skills: readonly Skill[]): Skill[] {
  const kept: Skill[] = [];
  for (const skill of skills) {
    if (!isValidSkillName(skill.name)) {
      logSkillProblemOnce(
        `name\u0000${skill.filePath}`,
        `[pibot] skill name breaks the Agent Skills spec, not advertised: ${skill.name} (${skill.filePath})`,
      );
      continue;
    }
    const description = clipSkillDescription(skill.description);
    kept.push(description === skill.description ? skill : { ...skill, description });
  }
  return kept;
}

export interface SkillInfo {
  name: string;
  description: string;
  /** SKILL.md path relative to the skills directory */
  path: string;
  updatedAt: number;
}

function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** listSkills runs after every turn, so a skill problem is worth one log line per process. */
const loggedSkillProblems = new Set<string>();

function logSkillProblemOnce(key: string, message: string): void {
  if (loggedSkillProblems.has(key)) return;
  loggedSkillProblems.add(key);
  console.warn(message);
}

/**
 * One row per skill name: two folders (or a loose file) may declare the same name, and one name is
 * one skill to the model. The first path in directory-name order wins, workspace before builtin
 * because the two directories are listed separately, and every loser is logged once.
 */
export function listSkills(dir: string): SkillInfo[] {
  const { skills } = loadSkillsFromDir({ dir, source: "pibot" });
  const candidates = skills
    .map((skill) => ({
      info: {
        name: skill.name,
        description: skill.description,
        path: relative(dir, skill.filePath),
        updatedAt: Math.trunc(mtimeOf(skill.filePath)),
      },
      filePath: skill.filePath,
    }))
    .sort((a, b) => a.info.path.localeCompare(b.info.path));
  const byName = new Map<string, SkillInfo>();
  for (const skill of candidates) {
    const kept = byName.get(skill.info.name);
    if (kept !== undefined) {
      logSkillProblemOnce(
        `duplicate\u0000${skill.filePath}`,
        `[pibot] duplicate skill name ${skill.info.name}: keeping ${kept.path}, ignoring ${skill.info.path}`,
      );
      continue;
    }
    byName.set(skill.info.name, skill.info);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface SkillDetail extends SkillInfo {
  /** SKILL.md as written, frontmatter included. Bodies cost nothing until someone opens one. */
  body: string;
}

/** One skill's SKILL.md, or null when the directory has no skill by that name. */
export function readSkill(dir: string, name: string): SkillDetail | null {
  const info = listSkills(dir).find((skill) => skill.name === name);
  if (info === undefined) return null;
  try {
    return { ...info, body: readFileSync(join(dir, info.path), "utf8") };
  } catch {
    return null;
  }
}

/**
 * Per-bot skill selection at `${dataDir}/bots/<botId>/skills.json`: a JSON array of the workspace
 * skill names this bot advertises. Built-in skills stay on for every bot. Without the file every
 * skill stays visible to every bot, so existing installs keep working unchanged.
 */
export function skillSelectionPath(dataDir: string, botId: string): string {
  return join(botStateDir(dataDir, botId), "skills.json");
}

/** Enabled workspace skill names, or undefined when the bot has no (readable) selection file. */
export function readSkillSelection(dataDir: string, botId: string): ReadonlySet<string> | undefined {
  let raw: string;
  try {
    raw = readFileSync(skillSelectionPath(dataDir, botId), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const names = parsed
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return new Set(names);
}

/** The two fields of a loaded skill the selection cares about. */
export interface SkillIdentity {
  name: string;
  filePath: string;
}

/**
 * Keeps built-in skills and the workspace skills this bot enabled. Undefined when the bot has no
 * selection file: pi then advertises everything, as before.
 */
export function skillSelectionFilter(
  selection: ReadonlySet<string> | undefined,
  builtinDir: string,
): ((skill: SkillIdentity) => boolean) | undefined {
  if (selection === undefined) return undefined;
  const builtinRoot = resolve(builtinDir) + sep;
  return (skill) => skill.filePath.startsWith(builtinRoot) || selection.has(skill.name);
}

/** Removes a skill's own directory (or its single file). Returns false when no such skill exists. */
export function deleteSkill(dir: string, name: string): boolean {
  const { skills } = loadSkillsFromDir({ dir, source: "pibot" });
  // Delete the copy listSkills shows, so one press removes the row the owner is looking at.
  const skill = [...skills]
    .filter((item) => item.name === name)
    .sort((a, b) => a.filePath.localeCompare(b.filePath))[0];
  if (skill === undefined) return false;
  const root = resolve(dir);
  const file = resolve(skill.filePath);
  const skillDir = dirname(file);
  if (!file.startsWith(root + sep)) return false;
  // A SKILL.md owns its directory; a loose .md in the root is removed alone.
  if (skillDir !== root && file.endsWith(`${sep}SKILL.md`)) {
    rmSync(skillDir, { recursive: true, force: true });
  } else {
    rmSync(file, { force: true });
  }
  return true;
}
