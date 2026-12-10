import type { SkillView } from "@pibot/protocol";

export function skillQueryOfDraft(draft: string): string | null {
  const match = /^\/(\S*)$/.exec(draft);
  return match?.[1] ?? null;
}

export function filterSkills(skills: SkillView[], query: string): SkillView[] {
  const lowerQuery = query.toLocaleLowerCase();
  if (lowerQuery === "") return skills;
  return skills.filter(
    (skill) =>
      skill.name.toLocaleLowerCase().includes(lowerQuery) ||
      skill.description.toLocaleLowerCase().includes(lowerQuery),
  );
}

export type SkillMenuAction =
  | { type: "move"; index: number }
  | { type: "pick" }
  | { type: "close" }
  | { type: "none" };

export function skillMenuAction(key: string, index: number, count: number): SkillMenuAction {
  if (count < 1) return { type: "none" };
  if (key === "ArrowDown") return { type: "move", index: (index + 1) % count };
  if (key === "ArrowUp") return { type: "move", index: (index - 1 + count) % count };
  if (key === "Enter" || key === "Tab") return { type: "pick" };
  if (key === "Escape") return { type: "close" };
  return { type: "none" };
}

export function skillInsertion(name: string): string {
  return `用「${name}」技能：`;
}
