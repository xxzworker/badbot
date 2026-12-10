import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { clipText } from "./follow-up.js";

const MAX_ITEMS = 5;
const MAX_ITEM_CHARS = 30;

export interface OpenWorkJob {
  title: string;
  startedAt: number;
}

export interface OpenWorkAsk {
  targetName: string;
  createdAt: number;
}

/** Running jobs and unanswered asks in one line. Empty when there is nothing open. */
export function renderOpenWork(input: {
  jobs: readonly OpenWorkJob[];
  asks: readonly OpenWorkAsk[];
  now: number;
}): string {
  const all: string[] = [];
  for (const job of input.jobs) {
    all.push(clipText(`${job.title}（${since(input.now, job.startedAt)} 起）`, MAX_ITEM_CHARS));
  }
  for (const ask of input.asks) {
    all.push(clipText(`等 ${ask.targetName} 回复（${since(input.now, ask.createdAt)} 起）`, MAX_ITEM_CHARS));
  }
  if (all.length === 0) return "";
  const shown = all.slice(0, MAX_ITEMS);
  // A silently clipped list reads as "this is all that is open", so the rest is counted.
  const left = all.length - shown.length;
  return `进行中：${shown.join("；")}${left === 0 ? "" : `（还有 ${String(left)} 项）`}`;
}

/** A start time, not an age: a minute counter would make every turn's note differ. */
function since(now: number, at: number): string {
  const date = new Date(at);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return new Date(now).toDateString() === date.toDateString() ? clock : `${String(date.getMonth() + 1)}月${String(date.getDate())}日 ${clock}`;
}

export const OPEN_WORK_CUSTOM_TYPE = "open_work";
const OPEN_WORK_PREFIX = "[状态，不是用户消息] ";
const OPEN_WORK_CLEARED = "进行中：无";

/** Text of the last open-work note still in the model's context, if any. */
function lastOpenWorkNote(entries: readonly unknown[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (typeof entry !== "object" || entry === null) continue;
    if (!("type" in entry) || entry.type !== "custom_message") continue;
    if (!("customType" in entry) || entry.customType !== OPEN_WORK_CUSTOM_TYPE) continue;
    return "content" in entry && typeof entry.content === "string" ? entry.content : undefined;
  }
  return undefined;
}

/**
 * Tell the model about open work with a hidden message at the start of a run, only when it changed.
 *
 * It used to sit in the system prompt, but models without mid-conversation system messages get
 * every prompt change folded into the leading system message, so each job start or end re-sent the
 * whole history uncached. A message appended to the transcript keeps the cached prefix intact.
 */
export function createOpenWorkExtension(getOpenWork: () => string): InlineExtension {
  return {
    name: "pibot-open-work",
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", (_event, ctx) => {
        const last = lastOpenWorkNote(ctx.sessionManager.buildContextEntries());
        const current = getOpenWork();
        if (current === "" && (last === undefined || last === OPEN_WORK_PREFIX + OPEN_WORK_CLEARED)) return undefined;
        const content = OPEN_WORK_PREFIX + (current === "" ? OPEN_WORK_CLEARED : current);
        if (content === last) return undefined;
        return { message: { customType: OPEN_WORK_CUSTOM_TYPE, content, display: false } };
      });
    },
  };
}
