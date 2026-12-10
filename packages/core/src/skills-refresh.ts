import type { InlineExtension, Skill } from "@earendil-works/pi-coding-agent";
import { lastNote } from "./runtime-context.js";

/** Hidden note for skills that changed after the system prompt was built. */
export const SKILLS_UPDATE_CUSTOM_TYPE = "skills_update";
export const SKILLS_IN_SYNC = "技能列表和系统提示里的一致了。";

/**
 * Skills added, removed or re-described mid-session reach the bot as a hidden note: rewriting the
 * system prompt would cost every shell bot its whole prompt cache. The prompt catches up at the
 * next compaction, which has already spent that cache.
 */
export function createSkillsRefreshExtension(current: () => Skill[]): InlineExtension {
  return {
    name: "pibot-skills-refresh",
    hidden: true,
    factory: (pi) => {
      let refreshed: Skill[] | undefined;
      pi.on("session_compact", () => {
        refreshed = current();
      });
      pi.on("before_agent_start", (event, ctx) => {
        if (refreshed !== undefined) event.systemPromptOptions.skills = refreshed;
        const content = skillsDelta(event.systemPromptOptions.skills ?? [], current());
        const last = lastNote(ctx.sessionManager.buildContextEntries(), SKILLS_UPDATE_CUSTOM_TYPE);
        // Back to what the prompt lists: say so once, or the last note would still stand.
        const note = content === "" && last !== undefined && last !== SKILLS_IN_SYNC ? SKILLS_IN_SYNC : content;
        if (note === "" || note === last) return undefined;
        return { message: { customType: SKILLS_UPDATE_CUSTOM_TYPE, content: note, display: false } };
      });
    },
  };
}

function skillsByName(items: readonly Skill[]): Map<string, Skill> {
  const map = new Map<string, Skill>();
  for (const skill of items) {
    if (!map.has(skill.name)) map.set(skill.name, skill);
  }
  return new Map([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/** 「技能有变化，以这里为准：新增 a — 描述（路径）；改了 b 的说明 — …；删除 c，别再用。」 or "" when none. */
function skillsDelta(listed: readonly Skill[], now: readonly Skill[]): string {
  const before = skillsByName(listed);
  const after = skillsByName(now);
  const changes: string[] = [];
  for (const [name, skill] of after) {
    const prev = before.get(name);
    if (prev === undefined) {
      changes.push(`新增 ${name} — ${skill.description}（${skill.filePath}）`);
    } else if (prev.description !== skill.description || prev.filePath !== skill.filePath) {
      changes.push(`改了 ${name} 的说明 — ${skill.description}（${skill.filePath}）`);
    }
  }
  for (const [name] of before) {
    if (!after.has(name)) changes.push(`删除 ${name}，别再用`);
  }
  return changes.length === 0 ? "" : `技能有变化，以这里为准：${changes.join("；")}。`;
}
