import {
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_TAGS,
  groupMemoriesByTag,
  splitMemoryTag,
  type MemoryTag,
  type MemoryView,
} from "@pibot/protocol";

/** The store counts characters people see: an emoji is one, not two UTF-16 units. */
export function memoryChars(text: string): number {
  return Array.from(text).length;
}

function isMemoryTag(value: string): value is MemoryTag {
  return (MEMORY_TAGS as readonly string[]).includes(value);
}

/** One notebook as the owner edits it: a `## 标签` heading per group, a `- ` line per note. */
export function notebookText(notes: readonly MemoryView[]): string {
  return groupMemoriesByTag(notes)
    .map((group) => [`## ${group.tag}`, ...group.items.map((note) => `- ${splitMemoryTag(note.text).text}`)].join("\n"))
    .join("\n\n");
}

export interface NotebookPlan {
  /** what the owner has to fix before saving; the lists are empty then */
  error: string | null;
  remove: string[];
  add: string[];
  /** the notebook's size once saved, counted the way the store counts it */
  chars: number;
}

/**
 * What saving `text` over `notes` changes. A line with the same heading and words as a note keeps that
 * note as it is; the other notes go and the other lines are added as `[标签] 内容`. A line may carry its
 * own `[标签]`; lines above any heading are 其他. The same line twice is kept once.
 */
export function planNotebook(notes: readonly MemoryView[], text: string): NotebookPlan {
  const failed = (error: string): NotebookPlan => ({ error, remove: [], add: [], chars: 0 });
  const kept = new Set<string>();
  const seen = new Set<string>();
  const add: string[] = [];
  let chars = 0;
  let tag: MemoryTag = "其他";
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "") continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line)?.[1]?.trim();
    if (heading !== undefined) {
      if (!isMemoryTag(heading)) return failed(`第 ${String(index + 1)} 行：小标题只能是 ${MEMORY_TAGS.join("、")}`);
      tag = heading;
      continue;
    }
    const body = line.replace(/^[-*•]\s*/, "");
    const own = splitMemoryTag(body);
    const entry = own.text !== body ? own : { tag, text: body };
    const key = `${entry.tag}\n${entry.text}`;
    if (entry.text === "" || seen.has(key)) continue;
    seen.add(key);
    const match = notes.find((note) => {
      if (kept.has(note.id)) return false;
      const split = splitMemoryTag(note.text);
      return split.tag === entry.tag && split.text === entry.text;
    });
    if (match !== undefined) {
      kept.add(match.id);
      chars += memoryChars(match.text);
      continue;
    }
    const stored = `[${entry.tag}] ${entry.text}`;
    if (memoryChars(stored) > MEMORY_ENTRY_MAX_CHARS) {
      return failed(`第 ${String(index + 1)} 行太长了，一条最多 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`);
    }
    add.push(stored);
    chars += memoryChars(stored);
  }
  return { error: null, remove: notes.filter((note) => !kept.has(note.id)).map((note) => note.id), add, chars };
}
