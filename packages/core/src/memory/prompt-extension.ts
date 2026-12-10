import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/**
 * Put the whole volatile tail on the addendum for this run: memory, teammates and rooms together.
 * It replaces appendSystemPrompt outright, so pass every volatile section, never just one of them.
 */
export function applyVolatileSections(options: { appendSystemPrompt: string }, sections: readonly string[]): void {
  options.appendSystemPrompt = sections.filter((part) => part.trim() !== "").join("\n\n");
}

/**
 * Re-render the volatile sections after a compaction, not on every turn: any change to the system
 * prompt costs the whole history its prompt cache, and a compaction has already spent it. Between
 * compactions the bot sees its own memory writes in the transcript.
 */
export function createVolatilePromptExtension(getSections: () => readonly string[]): InlineExtension {
  return {
    name: "pibot-volatile-prompt",
    hidden: true,
    factory: (pi) => {
      let refreshed: readonly string[] | undefined;
      pi.on("session_compact", () => {
        refreshed = getSections();
      });
      pi.on("before_agent_start", (event) => {
        if (refreshed !== undefined) applyVolatileSections(event.systemPromptOptions, refreshed);
      });
    },
  };
}

/** One line of the memory snapshot; journals only ever show their newest few. */
export interface MemoryRefreshEntry {
  id: string;
  kind: "note" | "journal";
  line: string;
}

export interface MemoryPromptRefresh {
  revision: string;
  snapshot: string;
  entries: readonly MemoryRefreshEntry[];
}

/** Past this many changed lines the full snapshot is clearer than a list of edits. */
export const MEMORY_REFRESH_MAX_CHANGES = 8;

const REFRESH_LEAD = "长期记忆有变化（可能是你自己、主人或别的助手改的）；与你记下的冲突时按较新的做，把旧的改掉。";

/**
 * What changed since the bot last saw its memory. A journal leaving the list is not reported: only
 * the newest few are shown, so an old one dropping out is not a deletion.
 */
export function memoryRefreshDiff(
  before: readonly MemoryRefreshEntry[],
  after: readonly MemoryRefreshEntry[],
): { added: string[]; changed: string[]; removed: string[] } {
  const previous = new Map(before.map((entry) => [entry.id, entry]));
  const current = new Set(after.map((entry) => entry.id));
  const added: string[] = [];
  const changed: string[] = [];
  for (const entry of after) {
    const old = previous.get(entry.id);
    if (old === undefined) added.push(entry.line);
    else if (old.line !== entry.line) changed.push(`${old.line} → ${entry.line}`);
  }
  const removed = before.filter((entry) => entry.kind === "note" && !current.has(entry.id)).map((entry) => entry.line);
  return { added, changed, removed };
}

function refreshMessage(before: readonly MemoryRefreshEntry[], state: MemoryPromptRefresh): string | undefined {
  if (state.snapshot === "") return "长期记忆已更新：当前没有可注入的记忆。";
  const { added, changed, removed } = memoryRefreshDiff(before, state.entries);
  const count = added.length + changed.length + removed.length;
  if (count === 0) return undefined;
  if (count > MEMORY_REFRESH_MAX_CHANGES) return `${REFRESH_LEAD}以下是最新的有限快照：\n${state.snapshot}`;
  const list = (title: string, lines: string[]): string[] =>
    lines.length === 0 ? [] : [title, ...lines.map((line) => `- ${line}`)];
  return [REFRESH_LEAD, ...list("新增：", added), ...list("修改：", changed), ...list("删除：", removed)].join("\n");
}

/**
 * Keep the system prompt cacheable while making memory writes visible next run: a hidden note with
 * only the lines that changed, or the whole snapshot when most of it did.
 */
export function createMemoryRefreshExtension(getState: () => MemoryPromptRefresh): InlineExtension {
  return {
    name: "pibot-memory-refresh",
    hidden: true,
    factory: (pi) => {
      let seen = getState();
      pi.on("session_compact", () => {
        seen = getState();
      });
      pi.on("before_agent_start", () => {
        const state = getState();
        if (state.revision === seen.revision) return undefined;
        const before = seen.entries;
        seen = state;
        const content = refreshMessage(before, state);
        if (content === undefined) return undefined;
        return { message: { customType: "memory_refresh", content, display: false } };
      });
    },
  };
}
