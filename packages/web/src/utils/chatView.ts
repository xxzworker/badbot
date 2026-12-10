import { isSilentReply, type ToolCallView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import type { DisplayMode } from "./displayMode.js";
import { splitBubbles } from "./bubbles.js";

export interface ChatRow {
  message: ChatMessage;
  tools: ToolCallView[];
}

/** Survives replacing an optimistic send with the server echo (new id, same clientId). */
export function messageRowKey(message: { id: string; clientId?: string }): string {
  return message.clientId ?? message.id;
}

const LIST_CHUNK = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;

/** Invisible marker appended to a streaming reply: it lands in whichever chunk is still open. */
const OPEN_END = "\n\u2063";

/**
 * The part of a streaming reply whose bubbles are finished. The marker joins the chunk still
 * being written (or an unclosed code fence) and that chunk is dropped; after a blank line it forms
 * its own chunk, so the paragraph before it counts as done. A trailing list stays back too
 * because more items may join it.
 */
export function settledText(text: string): string {
  const chunks = splitBubbles(text + OPEN_END).slice(0, -1);
  while (chunks.length > 0 && LIST_CHUNK.test(chunks[chunks.length - 1]!)) chunks.pop();
  return chunks.join("\n\n");
}

/** An ask_user or request_secret row whose card still waits for the owner: the card shows it. */
export function isOpenCardTool(tool: ToolCallView): boolean {
  return (tool.name === "ask_user" || tool.name === "request_secret") && tool.status === "running";
}

/**
 * A routine the bot set, changed, paused or deleted. That is a result the owner should see (and
 * find again), not a folded step; reads (get/list) stay folded.
 */
export function isRoutineChange(tool: ToolCallView): boolean {
  return (
    tool.name === "update_routine" &&
    tool.status === "ok" &&
    !tool.summary.startsWith("查看") &&
    !tool.summary.startsWith("列出")
  );
}

/**
 * Rows the chat renders. "debug" shows everything as it streams. "bot" reads like a chat:
 * a bubble appears only once its text is complete, tool calls are hidden (files the bot
 * delivered stay), and a reply that is nothing but tool calls is not shown at all.
 */
export function chatRows(
  messages: readonly ChatMessage[],
  toolsByMessageId: ReadonlyMap<string, ToolCallView[]>,
  streamingMessageId: string | null,
  mode: DisplayMode,
): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const message of messages) {
    const tools = toolsByMessageId.get(message.id) ?? [];
    if (mode === "debug" || message.role !== "assistant") {
      rows.push({ message, tools });
      continue;
    }
    const kept = tools.filter(
      (tool) =>
        (tool.class === "card" && !isOpenCardTool(tool)) ||
        isRoutineChange(tool),
    );
    const shown = message.id === streamingMessageId ? settledText(message.text) : message.text;
    // The server blanks a silent "NO_REPLY"; an older server or an old transcript may not.
    const text = isSilentReply(shown) ? "" : shown;
    const hasAttachments = (message.attachments?.length ?? 0) > 0;
    if (text.trim() === "" && kept.length === 0 && !hasAttachments) continue;
    rows.push({ message: text === message.text ? message : { ...message, text }, tools: kept });
  }
  return rows;
}

const TOOL_PHRASES: Record<string, string> = {
  bash: "正在操作电脑",
  read: "正在查看文件",
  write: "正在写文件",
  edit: "正在修改文件",
  web_search: "正在搜索",
  web_fetch: "正在看网页",
  session_search: "正在翻聊天记录",
  memory: "正在记下来",
  update_routine: "正在处理定时任务",
  schedule_wakeup: "正在设置提醒",
  cancel_wakeup: "正在取消提醒",
  list_wakeups: "正在查看提醒",
  update_plan: "正在整理计划",
  generate_image: "正在画图",
  check_job: "正在查看后台任务",
  stop_job: "正在停止后台任务",
  attach_file: "正在附上文件",
  run_subagent: "正在请帮手处理",
  ask_bot: "正在问其他助手",
  message_user: "正在发消息",
  message_room: "正在发到群聊",
  ask_user: "正在问你",
};

const BROWSER_PHRASES: Array<[RegExp, string]> = [
  [/navigate|open|goto/, "正在打开网页"],
  [/click/, "正在点网页"],
  [/type|fill|press|select/, "正在网页上输入"],
  [/screenshot|snapshot/, "正在看网页"],
];

const INTENT_MAX_CHARS = 20;

function intentText(tool: ToolCallView): string | undefined {
  const intent = tool.intent?.trim();
  if (intent === undefined || intent === "") return undefined;
  const chars = Array.from(intent);
  return chars.length <= INTENT_MAX_CHARS ? intent : chars.slice(0, INTENT_MAX_CHARS).join("");
}

/** One short Chinese phrase for a running tool ("正在操作电脑…"); never shows commands or paths. */
export function activityText(tool: ToolCallView): string {
  const intent = intentText(tool);
  if (intent !== undefined) return intent;
  let phrase = TOOL_PHRASES[tool.name];
  if (phrase === undefined && tool.name.startsWith("mcp__")) {
    const action = tool.name.split("__")[2] ?? "";
    phrase = action.startsWith("browser_")
      ? (BROWSER_PHRASES.find(([pattern]) => pattern.test(action))?.[1] ?? "正在用浏览器")
      : "正在使用工具";
  }
  return `${phrase ?? "正在处理"}…`;
}

/** The tool the bot is running right now (latest start wins), if any. */
export function runningTool(tools: Iterable<ToolCallView>): ToolCallView | null {
  let latest: ToolCallView | null = null;
  for (const tool of tools) {
    if (tool.status === "running" && (latest === null || tool.startedAt >= latest.startedAt)) latest = tool;
  }
  return latest;
}
