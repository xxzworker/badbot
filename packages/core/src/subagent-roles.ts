import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "./models.js";

/**
 * Role presets shipped with pibot (`packages/core/subagent-roles/<name>.md`).
 * Loaded the same way as built-in skills: next to `src/` or `dist/`.
 */
export const SUBAGENT_ROLES_DIR = fileURLToPath(new URL("../subagent-roles", import.meta.url));

export const DEFAULT_SUBAGENT_ROLE = "general";

export type SubagentEffort = "low" | "high";

/** Tool names a child must never get, even if a role lists them. */
const NESTED_TOOL_NAMES = new Set(["run_subagent", "message_subagent", "check_subagent"]);

export interface SubagentRole {
  name: string;
  description: string;
  /**
   * Allowed child tool names; a trailing `*` matches a prefix (`mcp__browser__*`),
   * and a leading `!` excludes matching names (`!mcp__browser__*`).
   * `undefined` means inherit every parent tool except nesting (`run_subagent` / `message_subagent` / `check_subagent`),
   * except for `general`, which never inherits (see `selectChildTools`).
   */
  tools: string[] | undefined;
  /** Full model id (`provider/id` or bare id); absent = the parent bot's model. */
  model?: string;
  systemPrompt: string;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match === null) return { meta: {}, body: raw.trim() };
  const block = match[1];
  const rest = match[2];
  if (block === undefined || rest === undefined) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { meta, body: rest.trim() };
}

export function loadSubagentRoles(dir = SUBAGENT_ROLES_DIR): Map<string, SubagentRole> {
  const roles = new Map<string, SubagentRole>();
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".md"));
  } catch {
    return roles;
  }
  for (const file of files) {
    const raw = readFileSync(join(dir, file), "utf8");
    const { meta, body } = parseFrontmatter(raw);
    const name = (meta["name"] ?? file.replace(/\.md$/i, "")).trim();
    if (name === "") continue;
    const toolsRaw = meta["tools"];
    const tools =
      toolsRaw === undefined || toolsRaw === ""
        ? undefined
        : toolsRaw
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item !== "");
    const model = meta["model"]?.trim();
    roles.set(name, {
      name,
      description: meta["description"] ?? "",
      tools,
      ...(model !== undefined && model !== "" ? { model } : {}),
      systemPrompt: body,
    });
  }
  return roles;
}

export function resolveSubagentRole(name: string | undefined, dir = SUBAGENT_ROLES_DIR): SubagentRole {
  const roles = loadSubagentRoles(dir);
  const key = (name ?? DEFAULT_SUBAGENT_ROLE).trim() || DEFAULT_SUBAGENT_ROLE;
  const role = roles.get(key);
  if (role === undefined) {
    const available = [...roles.keys()].sort().join("、") || "（无）";
    throw new Error(`未知角色：${key}。可用：${available}`);
  }
  return role;
}

/**
 * The role's model wins over the caller's. The thinking level comes from the caller's
 * 子任务思考 setting unless a new general child specifies an effort level (`low` / `high`).
 */
export function resolveChildSettings(
  role: SubagentRole,
  fallback: { model: string; thinkingLevel?: ThinkingLevel; effort?: SubagentEffort; isResume?: boolean },
): { model: string; thinkingLevel: ThinkingLevel } {
  const effort = fallback.effort;
  const useEffort = effort !== undefined && role.name === DEFAULT_SUBAGENT_ROLE && fallback.isResume !== true;
  return {
    model: role.model ?? fallback.model,
    thinkingLevel: useEffort ? effort : (fallback.thinkingLevel ?? "high"),
  };
}

function matchesToolPattern(name: string, pattern: string): boolean {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/**
 * Parent tools the child may use for this role; nesting is always dropped.
 * `general` is always an explicit allowlist: a missing `tools` line yields nothing, never the parent's set.
 */
export function selectChildTools(
  parentTools: readonly ToolDefinition[],
  role: SubagentRole | undefined,
): ToolDefinition[] {
  const inherited = parentTools.filter((tool) => !NESTED_TOOL_NAMES.has(tool.name));
  if (role?.tools === undefined) return role?.name === DEFAULT_SUBAGENT_ROLE ? [] : inherited;
  const allow = role.tools.filter((item) => !item.startsWith("!"));
  const deny = role.tools
    .filter((item) => item.startsWith("!"))
    .map((item) => item.slice(1))
    .filter((item) => item !== "");
  return inherited.filter(
    (tool) =>
      allow.some((pattern) => matchesToolPattern(tool.name, pattern)) &&
      !deny.some((pattern) => matchesToolPattern(tool.name, pattern)),
  );
}
