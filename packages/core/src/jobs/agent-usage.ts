/** Counts one coding agent reports for itself; every CLI names them a little differently. */
export interface JobUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const EMPTY_USAGE: JobUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Read one stream-json line from a coding agent.
 *
 * Claude Code sends usage on every assistant message (already a per-turn count) and a grand
 * total on the result line; Codex sends totals on turn.completed. A total replaces the running
 * sum, a per-turn count adds to it, so nothing is counted twice.
 */
export function usageEvent(line: string): { usage: JobUsage; total: boolean } | undefined {
  const trimmed = line.trim();
  // Cheap filter first: a build log is mostly lines that are not JSON at all.
  if (!trimmed.startsWith("{")) return undefined;
  if (!trimmed.includes("\"usage\"") && !trimmed.includes("token")) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const usage = field(event, "usage") ?? field(field(event, "message"), "usage") ?? field(field(event, "info"), "usage");
  if (typeof usage !== "object" || usage === null) return undefined;
  const counts: JobUsage = {
    input: num(field(usage, "input_tokens")) || num(field(usage, "prompt_tokens")),
    output: num(field(usage, "output_tokens")) || num(field(usage, "completion_tokens")),
    cacheRead: num(field(usage, "cache_read_input_tokens")) || num(field(usage, "cached_input_tokens")),
    cacheWrite: num(field(usage, "cache_creation_input_tokens")),
  };
  if (counts.input + counts.output + counts.cacheRead + counts.cacheWrite === 0) return undefined;
  return { usage: counts, total: field(event, "type") !== "assistant" };
}

/** Fold one event into the running total. Totals replace; per-turn counts add. */
export function addUsage(base: JobUsage | undefined, event: { usage: JobUsage; total: boolean }): JobUsage {
  if (event.total) return event.usage;
  const start = base ?? EMPTY_USAGE;
  return {
    input: start.input + event.usage.input,
    output: start.output + event.usage.output,
    cacheRead: start.cacheRead + event.usage.cacheRead,
    cacheWrite: start.cacheWrite + event.usage.cacheWrite,
  };
}

/** Compact form for a job line: 12.4k in / 3.1k out / 40k cached. */
export function formatUsage(usage: JobUsage): string {
  const k = (value: number): string => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
  const parts = [`${k(usage.input)} in`, `${k(usage.output)} out`];
  if (usage.cacheRead > 0) parts.push(`${k(usage.cacheRead)} cached`);
  return parts.join(" / ");
}
