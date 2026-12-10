import { formatWakeupWhen } from "../wakeup-format.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const SSH_FILE_VERBS: Record<string, string> = { read: "读取", write: "写入", edit: "修改", upload: "上传", download: "下载" };

/**
 * Chinese one-liners for pibot tools (PIBOT_TOOL_NAMES comment).
 * Returns undefined for unknown names so the generic summariser can take over.
 */
export function summarizePibotTool(name: string, args: unknown): string | undefined {
  const record = asRecord(args);
  switch (name) {
    case "update_plan": {
      const items = record?.["items"];
      const count = Array.isArray(items) ? items.length : 0;
      return count > 0 ? `更新计划：${count} 项` : "更新计划";
    }
    case "update_routine": {
      const action = readString(record, "action");
      const prompt = readString(record, "prompt") ?? readString(record, "note") ?? "";
      const label = readString(record, "name") ?? prompt;
      const atText = readString(record, "at");
      const inText = readString(record, "in");
      const atMs = readNumber(record, "atMs");
      const when =
        atMs !== undefined ? formatWakeupWhen(atMs) : (atText ?? inText ?? "");
      if (action === "get") return "查看定时任务";
      if (action === "list") return "列出定时任务";
      if (action === "pause") return "暂停定时任务";
      if (action === "resume") return "恢复定时任务";
      if (action === "delete") {
        const id = readString(record, "id");
        return id !== undefined ? `删除定时任务 ${id.slice(0, 8)}` : "删除定时任务";
      }
      if (action === "update") {
        return label !== "" ? `改定时任务：${label}` : "改定时任务";
      }
      const head = when !== "" ? `定时任务 ${when}` : "已设定时任务";
      return label !== "" ? `${head}：${label}` : head;
    }
    case "schedule_wakeup": {
      const note = readString(record, "note") ?? "";
      const atText = readString(record, "at");
      const inText = readString(record, "in");
      const atMs = readNumber(record, "atMs");
      const when =
        atMs !== undefined ? formatWakeupWhen(atMs) : (atText ?? inText ?? "");
      const head = when !== "" ? `定时任务 ${when}` : "已设定时任务";
      return note !== "" ? `${head}：${note}` : head;
    }
    case "cancel_wakeup": {
      const id = readString(record, "id");
      return id !== undefined ? `删除定时任务 ${id.slice(0, 8)}` : "删除定时任务";
    }
    case "list_wakeups":
      return "列出定时任务";
    case "memory": {
      const action = readString(record, "action");
      const text = readString(record, "text") ?? "";
      const oldText = readString(record, "old_text") ?? "";
      if (action === "remove") return oldText !== "" ? `忘掉：${oldText}` : "忘掉一条记忆";
      if (action === "replace") return text !== "" ? `更新记忆：${text}` : "更新记忆";
      return text !== "" ? `记住：${text}` : "记住一条笔记";
    }
    case "session_search": {
      const query = readString(record, "query");
      return query !== undefined ? `搜索聊天记录：${query}` : "搜索聊天记录";
    }
    case "check_job": {
      const id = readString(record, "id");
      return id !== undefined ? `查看后台任务 ${id.slice(0, 8)}` : "查看后台任务";
    }
    case "stop_job": {
      const id = readString(record, "id");
      return id !== undefined ? `停止后台任务 ${id.slice(0, 8)}` : "停止后台任务";
    }
    case "web_search": {
      const query = readString(record, "query");
      return query !== undefined ? `搜索：${query}` : "搜索网页";
    }
    case "web_fetch": {
      const url = readString(record, "url");
      if (url === undefined) return "读取网页";
      try {
        const parsed = new URL(url);
        const path = parsed.pathname === "/" ? "" : parsed.pathname;
        return `读取网页：${parsed.host}${path}`;
      } catch {
        return `读取网页：${url}`;
      }
    }
    case "mcp_status": {
      const action = readString(record, "action");
      const name = readString(record, "name");
      if (action === "restart") return name !== undefined ? `重启 MCP：${name}` : "重启 MCP 服务器";
      return "查看 MCP 状态";
    }
    case "run_subagent": {
      const task = readString(record, "task");
      const firstLine = task?.split("\n")[0]?.trim() ?? "";
      return firstLine !== "" ? `子任务：${firstLine}` : "子任务";
    }
    case "check_subagent": {
      const id = readString(record, "id");
      return id !== undefined ? `查看子任务 ${id.slice(0, 8)}` : "查看子任务";
    }
    case "message_subagent": {
      const text = readString(record, "text");
      const firstLine = text?.split("\n")[0]?.trim() ?? "";
      return firstLine !== "" ? `给子任务加一句：${firstLine}` : "给子任务加一句";
    }
    case "generate_image": {
      const prompt = readString(record, "prompt");
      return prompt !== undefined ? `生图：${prompt}` : "生成图片";
    }
    case "attach_file": {
      const name = readString(record, "name") ?? readString(record, "path");
      return name !== undefined ? `附上文件：${name.replace(/^.*[/\\]/, "")}` : "附上文件";
    }
    case "message_user": {
      const text = readString(record, "text");
      return text !== undefined ? `即时汇报：${text}` : "即时汇报";
    }
    case "message_room": {
      const text = readString(record, "text");
      const room = readString(record, "room");
      if (text !== undefined && room !== undefined) return `发到群聊 ${room}：${text}`;
      if (text !== undefined) return `发到群聊：${text}`;
      return "发到群聊";
    }
    case "create_room": {
      const name = readString(record, "name");
      const members = record?.["members"];
      const head = name !== undefined ? `建群：${name}` : "建群";
      return Array.isArray(members) && members.length > 0
        ? `${head}（${String(members.length + 1)} 人）`
        : head;
    }
    case "update_room": {
      const room = readString(record, "room");
      return room !== undefined ? `改群：${room}` : "改群聊";
    }
    case "update_self": {
      const name = readString(record, "name");
      const avatar = readString(record, "avatar");
      if (name !== undefined && avatar !== undefined) return `改名换头像：${name} ${avatar}`;
      if (name !== undefined) return `改名：${name}`;
      if (avatar !== undefined) return `换头像：${avatar}`;
      return "改自己的名字或头像";
    }
    case "ask_user": {
      const question = readString(record, "question");
      return question !== undefined ? `问你：${question}` : "问你";
    }
    case "request_secret": {
      const keyName = readString(record, "keyName");
      return keyName !== undefined ? `请求密钥：${keyName}` : "请求密钥";
    }
    case "ask_bot": {
      const bot = readString(record, "bot");
      return bot !== undefined ? `询问 ${bot}` : "询问其他机器人";
    }
    case "ssh": {
      // Which machine, then what: `ssh: [mac] pnpm test`, `ssh: [mac] 读取 src/a.ts`.
      const host = readString(record, "host") ?? "?";
      const action = readString(record, "action") ?? "run";
      const verb = SSH_FILE_VERBS[action];
      const target = verb === undefined
        ? (readString(record, "command") ?? "").split(/\r?\n/, 1)[0] ?? ""
        : `${verb} ${readString(record, action === "upload" ? "localPath" : "path") ?? ""}`;
      return `ssh: [${host}] ${target.slice(0, 160)}`.trimEnd();
    }
    default:
      return undefined;
  }
}
