import type { ContextEvent, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";

type ContextMessage = ContextEvent["messages"][number];

/** Playwright MCP tools are all named browser_*; pibot exposes them as mcp__<server>__browser_*. */
const PAGE_STATE_TOOL = /^mcp__.+__browser_/;

/** Results shorter than this are receipts or errors, not page state worth trimming. */
const PAGE_STATE_MIN_CHARS = 1_000;

export const STALE_PAGE_STATE_NOTE = "[之前查看的网页内容已省略以节省上下文；需要时请重新获取页面快照。]";

/**
 * A tool result this big is a log or a build, not something the model reads line by line. Only
 * results already spilled to a file are replaced, because the model must be able to read the
 * original back; anything we cannot point at stays untouched.
 */
export const TOOL_OUTPUT_MIN_CHARS = 8_000;

/** Where a spilled output can be found: pi's bash reports it in details, the output cut in its text. */
export function spilledPathOf(text: string, details: unknown): string | undefined {
  if (typeof details === "object" && details !== null) {
    const full = (details as Record<string, unknown>)["fullOutputPath"];
    if (typeof full === "string" && full !== "") return full;
  }
  const english = /Full output: (\S+)/.exec(text);
  if (english?.[1] !== undefined) return english[1];
  const cut = /全文在 ([^\s，]+?)。/.exec(text);
  if (cut?.[1] !== undefined) return cut[1];
  // ssh's own note before exec/output-cut.ts; still in older transcripts.
  const chinese = /全文 \d+ 字符在 (\S+?)(?:）|\]|\s|$)/.exec(text);
  return chinese?.[1];
}

export function prunedToolOutputNote(toolName: string, chars: number, path: string): string {
  return `[较早的 ${toolName} 输出已省略以节省上下文：共 ${String(chars)} 字符，全文在 ${path}，需要时读那个文件。]`;
}

function textLength(message: ContextMessage): number {
  if (!("content" in message) || !Array.isArray(message.content)) return 0;
  let total = 0;
  for (const part of message.content) {
    if (part.type === "text") total += part.text.length;
  }
  return total;
}

function isPageState(message: ContextMessage): boolean {
  return (
    message.role === "toolResult" &&
    PAGE_STATE_TOOL.test(message.toolName) &&
    !message.isError &&
    textLength(message) >= PAGE_STATE_MIN_CHARS
  );
}

/**
 * Replace large browser page-state results of earlier runs with a short note.
 *
 * A page snapshot is stale once its run is over, yet a persistent bot would resend every
 * snapshot it ever took on every later request. Only results before the latest user message
 * are trimmed: inside a run the transcript prefix stays byte-identical, so the provider's
 * prompt cache keeps working (pruning on every step costs more than it saves when cached input
 * is cheap). Idea from rakazo's context-pruning (Apache-2.0), re-implemented.
 */
export function pruneStalePageState(messages: readonly ContextMessage[]): ContextMessage[] | undefined {
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  let pruned: ContextMessage[] | undefined;
  for (let index = 0; index < lastUser; index += 1) {
    const message = messages[index];
    if (message === undefined || !isPageState(message) || message.role !== "toolResult") continue;
    pruned ??= [...messages];
    pruned[index] = { ...message, content: [{ type: "text", text: STALE_PAGE_STATE_NOTE }] };
  }
  return pruned;
}

/**
 * Replace large shell and ssh results of earlier runs with a pointer to the spilled file.
 *
 * Outputs are cut to OUTPUT_CUT_MAX_CHARS in the turn now (exec/output-cut.ts), so this mostly
 * catches results from before that cut: up to 50KB each, still in older transcripts.
 *
 * Same boundary as the page-state rule: only results before the latest user message, so the
 * prefix of the current run stays byte-identical and the provider prompt cache keeps hitting.
 */
export function pruneStaleToolOutput(messages: readonly ContextMessage[]): ContextMessage[] | undefined {
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  let pruned: ContextMessage[] | undefined;
  for (let index = 0; index < lastUser; index += 1) {
    const message = messages[index];
    if (message === undefined || message.role !== "toolResult" || message.isError) continue;
    const chars = textLength(message);
    if (chars < TOOL_OUTPUT_MIN_CHARS) continue;
    const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const path = spilledPathOf(text, "details" in message ? message.details : undefined);
    if (path === undefined) continue;
    pruned ??= [...messages];
    pruned[index] = {
      ...message,
      content: [{ type: "text", text: prunedToolOutputNote(message.toolName, chars, path) }],
    };
  }
  return pruned;
}

const pageStatePruning: ExtensionFactory = (pi) => {
  pi.on("context", (event) => {
    const pages = pruneStalePageState(event.messages);
    const outputs = pruneStaleToolOutput(pages ?? event.messages);
    if (pages === undefined && outputs === undefined) return undefined;
    return { messages: outputs ?? pages ?? event.messages };
  });
};

/** Inline pi extension: loaded even with noExtensions, adds no tools and no prompt text. */
export const CONTEXT_PRUNING_EXTENSION: InlineExtension = {
  name: "pibot-context-pruning",
  factory: pageStatePruning,
  hidden: true,
};
