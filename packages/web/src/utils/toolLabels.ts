import { PIBOT_TOOL_NAMES, type PibotToolName, type ToolCallView } from "@pibot/protocol";
import { workingLabelFromTool } from "./presence.js";

/**
 * Built-in pi tools and their user-visible Chinese labels.
 */
export const PI_TOOL_LABELS: Record<string, string> = {
  read: "读取文件",
  write: "写入文件",
  edit: "修改文件",
  ls: "查看目录",
  grep: "搜索内容",
  find: "查找文件",
  bash: "运行命令",
};

/**
 * Built-in pibot tools and their user-visible Chinese labels.
 */
export const PIBOT_TOOL_LABELS: Record<PibotToolName, string> = {
  update_plan: "更新计划",
  memory: "记录记忆",
  update_routine: "定时任务",
  session_search: "搜索会话",
  web_search: "联网搜索",
  web_fetch: "抓取网页",
  generate_image: "生成图片",
  check_job: "查看任务",
  stop_job: "停止任务",
  request_secret: "请求密钥",
  attach_file: "附上文件",
  run_subagent: "运行子任务",
  message_subagent: "给子任务加一句",
  message_user: "发送消息",
  message_room: "发到群聊",
  ask_user: "询问选择",
};

/**
 * Map browser MCP sub-actions to clean Chinese labels.
 */
function getBrowserActionLabel(action: string): string {
  const lower = action.toLowerCase();
  if (lower.includes("open") || lower.includes("navigate") || lower.includes("goto") || lower.includes("url")) {
    return "打开网页";
  }
  if (lower.includes("click")) {
    return "点击";
  }
  if (lower.includes("type") || lower.includes("fill") || lower.includes("input") || lower.includes("write")) {
    return "输入";
  }
  if (lower.includes("screenshot") || lower.includes("capture") || lower.includes("snapshot")) {
    return "截图";
  }
  if (lower.includes("scroll")) {
    return "滚动";
  }
  if (lower.includes("hover")) {
    return "悬停";
  }
  if (lower.includes("press") || lower.includes("key")) {
    return "按键";
  }
  return action || "浏览";
}

/**
 * Get the Chinese label for any tool name.
 * pi built-ins, PIBOT_TOOL_NAMES, mcp__browser__*, and mcp__<server>__<tool> are resolved.
 * Never allows a raw English tool name to reach the UI.
 */
export function getToolLabel(name: string): string {
  if (name in PI_TOOL_LABELS) {
    return PI_TOOL_LABELS[name]!;
  }

  if (name in PIBOT_TOOL_LABELS) {
    return PIBOT_TOOL_LABELS[name as PibotToolName];
  }

  // MCP tool prefix: mcp__<server>__<tool>
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    const server = parts[1] || "";
    const tool = parts.slice(2).join("__") || "";

    if (server === "browser") {
      const action = getBrowserActionLabel(tool);
      return `浏览器：${action}`;
    }

    if (server) {
      return server;
    }
  }

  // Fallback for custom or unknown tools: return a safe generic label
  return "执行工具";
}

/**
 * Running status for an active tool call. Same short words as presenceLabel.
 */
export function getRunningToolLabel(tool: ToolCallView): string {
  return workingLabelFromTool(tool);
}

/**
 * Format a tool call's summary for display in the expanded timeline.
 * Ensures clean Chinese presentation with no raw English tool names.
 */
export function formatProcessSummary(tool: ToolCallView): string {
  const name = tool.name;
  const rawSummary = tool.summary || "";

  if (name === "bash" || name === "exec") {
    const cmd = rawSummary.replace(/^(?:bash|exec):\s*/i, "").trim();
    return cmd ? `运行命令: ${cmd}` : "运行命令";
  }

  if (name === "ssh") {
    const { categoryLabel, verb, target } = parseToolCallDetails(tool);
    const where = categoryLabel === "远程" ? "远程" : `在 ${categoryLabel} 上`;
    return target ? `${where}${verb}: ${target}` : `${where}${verb}`;
  }

  if (name === "read" || name === "read_file" || name === "file_read") {
    const path = rawSummary.replace(/^(?:read|read_file|file_read):\s*/i, "").trim();
    return path ? `读取文件: ${path}` : "读取文件";
  }

  if (name === "write" || name === "write_file" || name === "file_write") {
    const path = rawSummary.replace(/^(?:write|write_file|file_write):\s*/i, "").trim();
    return path ? `写入文件: ${path}` : "写入文件";
  }

  if (name === "edit" || name === "edit_file") {
    const path = rawSummary.replace(/^(?:edit|edit_file):\s*/i, "").trim();
    return path ? `修改文件: ${path}` : "修改文件";
  }

  if (name === "ls") {
    const dir = rawSummary.replace(/^ls:\s*/i, "").trim();
    return dir ? `查看目录: ${dir}` : "查看目录";
  }

  if (name === "grep") {
    const pattern = rawSummary.replace(/^grep:\s*/i, "").trim();
    return pattern ? `搜索内容: ${pattern}` : "搜索内容";
  }

  if (name === "find") {
    const pattern = rawSummary.replace(/^find:\s*/i, "").trim();
    return pattern ? `查找文件: ${pattern}` : "查找文件";
  }

  if (name === "web_search") {
    const m = rawSummary.match(/^web_search:\s*(.*)$/i);
    const q = m ? m[1]?.trim().replace(/^["']|["']$/g, "") : rawSummary;
    return `联网搜索: ${q || rawSummary}`;
  }

  if (name === "web_fetch") {
    const urlMatch = rawSummary.match(/https?:\/\/([^\s/]+)/i);
    if (urlMatch && urlMatch[1]) {
      return `抓取网页: ${urlMatch[1]}`;
    }
    const cleanUrl = rawSummary.replace(/^web_fetch:\s*/i, "").trim();
    return cleanUrl ? `抓取网页: ${cleanUrl}` : "抓取网页";
  }

  if (name === "memory") {
    return rawSummary || "记录记忆";
  }

  if (
    name === "update_routine" ||
    name === "schedule_wakeup" ||
    name === "cancel_wakeup" ||
    name === "list_wakeups"
  ) {
    return rawSummary || getToolLabel(name);
  }

  if (name.startsWith("mcp__browser__")) {
    const parts = name.split("__");
    const action = getBrowserActionLabel(parts.slice(2).join("__"));
    const detail = rawSummary.replace(/^mcp__browser__[a-z0-9_-]+:\s*/i, "").trim();
    return detail ? `浏览器：${action} (${detail})` : `浏览器：${action}`;
  }

  if (name.startsWith("mcp__")) {
    const server = name.split("__")[1] || "MCP";
    const detail = rawSummary.replace(/^mcp__[a-z0-9_-]+__[a-z0-9_-]+:\s*/i, "").trim();
    return detail ? `${server}: ${detail}` : server;
  }

  const label = getToolLabel(name);
  if (rawSummary && rawSummary !== name) {
    const stripped = rawSummary.replace(new RegExp(`^${name}:\\s*`, "i"), "").trim();
    return stripped ? `${label}: ${stripped}` : label;
  }

  return label;
}

export type ToolCategory =
  | "bash"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "browser"
  | "memory"
  | "schedule"
  | "subagent"
  | "job"
  | "custom";

export interface ParsedToolCall {
  category: ToolCategory;
  categoryLabel: string;
  verb: string;
  target?: string | undefined;
}

/**
 * Deconstructs a tool call into category, display verb, and target parameter/path/command.
 * Enables structured, developer-friendly inspection in debug mode.
 */
export function parseToolCallDetails(tool: ToolCallView): ParsedToolCall {
  const name = tool.name;
  const rawSummary = tool.summary || "";

  if (name === "bash" || name === "exec") {
    const cmd = rawSummary.replace(/^(?:bash|exec):\s*/i, "").trim();
    return {
      category: "bash",
      categoryLabel: "终端",
      verb: "运行命令",
      target: cmd || undefined,
    };
  }

  if (name === "ssh") {
    // `ssh: [mac] pnpm test` or `ssh: [mac] 读取 src/a.ts`; older summaries have no [host].
    const match = /^ssh:\s*(?:\[([^\]]+)\]\s*)?(.*)$/is.exec(rawSummary);
    const host = match?.[1]?.trim();
    const rest = match?.[2]?.trim() ?? "";
    const file = /^(读取|写入|修改|上传|下载)\s+(.*)$/s.exec(rest);
    return {
      category: "bash",
      categoryLabel: host || "远程",
      verb: file ? `${file[1]}文件` : "执行命令",
      target: (file ? file[2] : rest) || undefined,
    };
  }

  if (name === "read" || name === "read_file" || name === "file_read") {
    const path = rawSummary.replace(/^(?:read|read_file|file_read):\s*/i, "").trim();
    return {
      category: "read",
      categoryLabel: "读取",
      verb: "读取文件",
      target: path || undefined,
    };
  }

  if (name === "edit" || name === "edit_file") {
    const path = rawSummary.replace(/^(?:edit|edit_file):\s*/i, "").trim();
    return {
      category: "edit",
      categoryLabel: "修改",
      verb: "修改文件",
      target: path || undefined,
    };
  }

  if (name === "write" || name === "write_file" || name === "file_write") {
    const path = rawSummary.replace(/^(?:write|write_file|file_write):\s*/i, "").trim();
    return {
      category: "write",
      categoryLabel: "写入",
      verb: "写入文件",
      target: path || undefined,
    };
  }

  if (name === "ls") {
    const dir = rawSummary.replace(/^ls:\s*/i, "").trim();
    return {
      category: "read",
      categoryLabel: "目录",
      verb: "查看目录",
      target: dir || undefined,
    };
  }

  if (name === "grep") {
    const pattern = rawSummary.replace(/^grep:\s*/i, "").trim();
    return {
      category: "search",
      categoryLabel: "检索",
      verb: "搜索内容",
      target: pattern || undefined,
    };
  }

  if (name === "find") {
    const pattern = rawSummary.replace(/^find:\s*/i, "").trim();
    return {
      category: "search",
      categoryLabel: "查找",
      verb: "查找文件",
      target: pattern || undefined,
    };
  }

  if (name === "web_search") {
    const m = rawSummary.match(/^web_search:\s*(.*)$/i);
    const q = m ? m[1]?.trim().replace(/^["']|["']$/g, "") : rawSummary;
    return {
      category: "search",
      categoryLabel: "搜索",
      verb: "联网搜索",
      target: q || undefined,
    };
  }

  if (name === "web_fetch") {
    const cleanUrl = rawSummary.replace(/^web_fetch:\s*/i, "").trim();
    return {
      category: "browser",
      categoryLabel: "网页",
      verb: "抓取网页",
      target: cleanUrl || undefined,
    };
  }

  if (name === "memory") {
    const content = rawSummary.replace(/^memory:\s*/i, "").trim();
    return {
      category: "memory",
      categoryLabel: "记忆",
      verb: "记录记忆",
      target: content && content !== "记录记忆" ? content : undefined,
    };
  }

  if (
    name === "update_routine" ||
    name === "schedule_wakeup" ||
    name === "cancel_wakeup" ||
    name === "list_wakeups"
  ) {
    const content = rawSummary.replace(new RegExp(`^${name}:\\s*`, "i"), "").trim();
    const label = getToolLabel(name);
    return {
      category: "schedule",
      categoryLabel: "定时任务",
      verb: label,
      target: content && content !== label ? content : undefined,
    };
  }

  if (name === "run_subagent" || name === "message_subagent" || name === "ask_bot") {
    const content = rawSummary.replace(new RegExp(`^${name}:\\s*`, "i"), "").trim();
    const label = getToolLabel(name);
    return {
      category: "subagent",
      categoryLabel: "帮手",
      verb: label,
      target: content && content !== label ? content : undefined,
    };
  }

  if (name === "check_job" || name === "stop_job") {
    const content = rawSummary.replace(new RegExp(`^${name}:\\s*`, "i"), "").trim();
    const label = getToolLabel(name);
    return {
      category: "job",
      categoryLabel: "任务",
      verb: label,
      target: content && content !== label ? content : undefined,
    };
  }

  if (name.startsWith("mcp__browser__")) {
    const parts = name.split("__");
    const action = getBrowserActionLabel(parts.slice(2).join("__"));
    const detail = rawSummary.replace(/^mcp__browser__[a-z0-9_-]+:\s*/i, "").trim();
    return {
      category: "browser",
      categoryLabel: "浏览器",
      verb: action,
      target: detail || undefined,
    };
  }

  if (name.startsWith("mcp__")) {
    const server = name.split("__")[1] || "MCP";
    const detail = rawSummary.replace(/^mcp__[a-z0-9_-]+__[a-z0-9_-]+:\s*/i, "").trim();
    return {
      category: "custom",
      categoryLabel: server,
      verb: "调用工具",
      target: detail || undefined,
    };
  }

  const label = getToolLabel(name);
  const stripped = rawSummary ? rawSummary.replace(new RegExp(`^${name}:\\s*`, "i"), "").trim() : "";
  return {
    category: "custom",
    categoryLabel: "工具",
    verb: label,
    target: stripped && stripped !== label ? stripped : undefined,
  };
}

/**
 * Summarize an array of tool calls into a single-line phrase.
 * Example: "读了 3 个文件 · 跑了 2 条命令", "改了 1 个文件 · 跑了 1 条命令"
 * Used as the collapsed summary header on mobile screens and compact views.
 */
export function formatToolGroupSummary(tools: readonly ToolCallView[]): string {
  if (tools.length === 0) {
    return "";
  }

  let readCount = 0;
  let editCount = 0;
  let writeCount = 0;
  let cmdCount = 0;
  let webSearchCount = 0;
  let codeSearchCount = 0;
  let webFetchCount = 0;
  let imageCount = 0;
  let browserCount = 0;
  let memoryCount = 0;
  let scheduleCount = 0;
  let subagentCount = 0;
  let planCount = 0;
  let askCount = 0;
  let otherCount = 0;

  for (const t of tools) {
    const name = t.name;
    if (name === "read" || name === "read_file" || name === "file_read") {
      readCount++;
    } else if (name === "edit" || name === "edit_file") {
      editCount++;
    } else if (name === "write" || name === "write_file" || name === "file_write") {
      writeCount++;
    } else if (name === "bash" || name === "exec") {
      cmdCount++;
    } else if (name === "web_search") {
      webSearchCount++;
    } else if (name === "grep" || name === "find" || name === "session_search" || name === "ls") {
      codeSearchCount++;
    } else if (name === "web_fetch") {
      webFetchCount++;
    } else if (name === "generate_image") {
      imageCount++;
    } else if (name.startsWith("mcp__browser__")) {
      browserCount++;
    } else if (name === "memory") {
      memoryCount++;
    } else if (
      name === "update_routine" ||
      name === "schedule_wakeup" ||
      name === "cancel_wakeup" ||
      name === "list_wakeups"
    ) {
      scheduleCount++;
    } else if (name === "run_subagent" || name === "message_subagent") {
      subagentCount++;
    } else if (name === "update_plan") {
      planCount++;
    } else if (name === "ask_user") {
      askCount++;
    } else {
      otherCount++;
    }
  }

  const parts: string[] = [];

  if (readCount > 0) {
    parts.push(`读了 ${readCount} 个文件`);
  }
  if (editCount > 0) {
    parts.push(`改了 ${editCount} 个文件`);
  }
  if (writeCount > 0) {
    parts.push(`写了 ${writeCount} 个文件`);
  }
  if (cmdCount > 0) {
    parts.push(`跑了 ${cmdCount} 条命令`);
  }
  if (webSearchCount > 0) {
    parts.push(`搜了 ${webSearchCount} 次网页`);
  }
  if (codeSearchCount > 0) {
    parts.push(`检索了 ${codeSearchCount} 次`);
  }
  if (webFetchCount > 0) {
    parts.push(`抓取了 ${webFetchCount} 个网页`);
  }
  if (imageCount > 0) {
    parts.push(`生成了 ${imageCount} 张图片`);
  }
  if (browserCount > 0) {
    parts.push(`浏览了 ${browserCount} 次`);
  }
  if (memoryCount > 0) {
    parts.push(`记了 ${memoryCount} 条记忆`);
  }
  if (subagentCount > 0) {
    parts.push(`派了 ${subagentCount} 个子任务`);
  }
  if (scheduleCount > 0) {
    parts.push(`设置了 ${scheduleCount} 个定时任务`);
  }
  if (planCount > 0) {
    parts.push("更新了计划");
  }
  if (askCount > 0) {
    parts.push("询问了选择");
  }
  if (otherCount > 0) {
    parts.push(`调用了 ${otherCount} 次工具`);
  }

  if (parts.length === 0) {
    return `用了 ${tools.length} 步`;
  }

  return parts.join(" · ");
}
