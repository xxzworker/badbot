/**
 * Default display name: the prompt's first clause, cut to 20 characters. A clause
 * reads like a name ("检查部署结果") where a hard cut leaves a chopped sentence.
 */
export function defaultRoutineName(prompt: string): string {
  const compact = prompt.trim().replace(/\s+/g, " ");
  if (compact === "") return "定时任务";
  const clause = compact.split(/[。；;，,！!？?\n]/)[0]?.trim() ?? "";
  const name = clause === "" ? compact : clause;
  return name.length <= 20 ? name : name.slice(0, 20);
}

export function routineDisplayName(timer: { name?: string; note: string }): string {
  const name = timer.name?.trim();
  if (name !== undefined && name !== "") return name;
  return defaultRoutineName(timer.note);
}
