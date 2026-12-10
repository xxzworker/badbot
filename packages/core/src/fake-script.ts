import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxContentBlock } from "@earendil-works/pi-ai/providers/faux";
import { stripSteerPrefix } from "./steer.js";

/**
 * Scripted replies for the offline demo model (PIBOT_FAKE_MODEL=1).
 *
 * Deterministic and keyless, but it exercises the real agent path: keywords in
 * the latest user message make it call pibot's own tools, and the follow-up
 * model call (after the tool results) writes a short closing reply.
 *   计划/步骤 -> update_plan    记住 -> memory    提醒 -> update_routine
 *   运行 -> bash                后台 -> bash (background)  删除 -> bash (approval)
 *   搜索 -> web_search          画 -> generate_image   子任务 -> run_subagent
 *   写文件 -> two write calls under demo/   后台子任务 -> background run_subagent
 *   选一个 -> ask_user          发文件 -> write, then attach_file on the next call
 *   问<bot名>：<问题> -> ask_bot         交给 @<成员名> -> mention that member in the reply
 *   汇报 -> message_user first, then any other keyword tools
 * Anything else is echoed back.
 */

type Message = TranscriptContext["messages"][number];

function textOf(message: Message): string {
  if (message.role === "toolResult") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/** Hidden runtime notes are context, not the latest owner message. */
function isHiddenStateNote(text: string): boolean {
  return (
    text.startsWith("[状态，不是用户消息]") ||
    text.startsWith("已开启：") ||
    text.startsWith("长期记忆已更新：") ||
    text.startsWith("长期记忆已更新；") ||
    text.startsWith("长期记忆有变化")
  );
}

function latestUserIndex(messages: readonly Message[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user" && !isHiddenStateNote(textOf(message))) return index;
  }
  return -1;
}

/** Room turns wrap the human rows in a prompt that also contains the room rules. */
function roomHumanText(text: string): string {
  const matches = [...text.matchAll(/(?:^|\n\n)\[群聊消息 · 用户\]\n([\s\S]*?)(?=\n\n\[群聊消息 · [^\n]+\]\n|$)/g)];
  return matches.at(-1)?.[1]?.trim() ?? text;
}

/** Who this session is in its latest room turn: the room header says "你是 <name>（id: <id>）。". */
function roomSelf(messages: readonly Message[]): { name: string; id: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const match = /你是 (.+?)（id: ([^）]+)）。/.exec(textOf(message));
    if (match?.[1] !== undefined && match[2] !== undefined) return { name: match[1], id: match[2] };
  }
  return undefined;
}

/**
 * Every member hears every line, and the room rules say whoever is not @-ed and has nothing to add
 * answers NO_REPLY. The offline model follows them as a real one would, so a demo room does not
 * echo every line around until the relay budget runs out:
 *   - a turn with the owner's line: silent when that line @-s other members, not this one (nor 所有人);
 *   - a turn woken only by members' posts: it answers only when one of them @-s this member.
 * A turn with neither (a wakeup or job note) is answered as before.
 */
function silentInRoom(prompt: string, self: { name: string; id: string } | undefined): boolean {
  if (self === undefined) return false;
  const rows = [...prompt.matchAll(/(?:^|\n\n)\[群聊消息 · ([^\]\n]+)\]\n([\s\S]*?)(?=\n\n\[群聊消息 · [^\n]+\]\n|$)/g)].map(
    (match) => ({ author: match[1] ?? "", text: match[2] ?? "" }),
  );
  if (rows.length === 0) return false;
  const mentions = (text: string): string[] => [...text.matchAll(/@([^\s@，,。！？!?；;：:\]]+)/g)].map((match) => match[1] ?? "");
  const mentionsMe = (text: string): boolean =>
    mentions(text).some((name) => name === self.name || name === self.id || name === "所有人");
  const owner = rows.filter((row) => row.author === "用户").at(-1);
  if (owner !== undefined) return mentions(owner.text).length > 0 && !mentionsMe(owner.text);
  return !rows.some((row) => mentionsMe(row.text));
}

function toolNamesSince(messages: readonly Message[], start: number): string[] {
  const names: string[] = [];
  for (const message of messages.slice(start + 1)) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "toolCall") names.push(block.name);
    }
  }
  return names;
}

const CLOSING: Record<string, string> = {
  update_plan: "计划已经列好",
  memory: "已经记下了",
  update_routine: "定时任务已经设好",
  bash: "命令已经执行",
  web_search: "搜索好了",
  web_fetch: "网页读完了",
  generate_image: "图已经画好",
  run_subagent: "子任务跑完了",
  message_user: "即时汇报已发送",
  ask_user: "已经问你了",
  ask_bot: "已经问过其他助手了",
  write: "文件已经写好",
  attach_file: "文件已经附上",
};

/** Text after the keyword, trimmed of punctuation, capped for the memory budget. */
function afterKeyword(text: string, keyword: string): string {
  const at = text.indexOf(keyword);
  const rest = at === -1 ? text : text.slice(at + keyword.length);
  const cleaned = rest.replace(/^[\s,，:：、]+/, "").split(/[，,。！？!?；;\n]/)[0]?.trim() ?? "";
  return (cleaned === "" ? text.trim() : cleaned).slice(0, 120);
}

export function fakeReply(context: TranscriptContext): AssistantMessage {
  const messages = context.messages;
  const userIndex = latestUserIndex(messages);
  const userText = userIndex === -1 ? "" : roomHumanText(stripSteerPrefix(textOf(messages[userIndex] as Message)).trim());
  const last = messages[messages.length - 1];

  // Second model call of a tool turn: close it with a short summary.
  if (last?.role === "toolResult") {
    // 发文件: attach only after the write finished (one batch would run both tools at once).
    if (userText.includes("发文件") && !toolNamesSince(messages, userIndex).includes("attach_file")) {
      return fauxAssistantMessage([fauxToolCall("attach_file", { path: "demo/note.md", name: "note.md" })], {
        stopReason: "toolUse",
      });
    }
    const done = [...new Set(toolNamesSince(messages, userIndex))]
      .map((name) => CLOSING[name] ?? `${name} 已完成`)
      .join("，");
    return fauxAssistantMessage(`（离线演示）好的，${done}。`);
  }

  if (userText.startsWith("[WAKEUP]")) {
    return fauxAssistantMessage(`（离线演示）提醒时间到：${userText.slice("[WAKEUP]".length).trim()}`);
  }

  if (userText.startsWith("你是定时任务")) {
    const quoted = userText.match(/---\n([\s\S]*?)\n---/);
    const body = quoted?.[1]?.trim() ?? "";
    return fauxAssistantMessage(body === "" ? "NO_REPLY" : `（离线演示）定时任务跑完：${body}`);
  }

  if (userText.startsWith("[JOB:routine]")) {
    return fauxAssistantMessage("NO_REPLY");
  }

  if (userIndex !== -1 && silentInRoom(stripSteerPrefix(textOf(messages[userIndex] as Message)), roomSelf(messages))) {
    return fauxAssistantMessage("NO_REPLY");
  }

  if (userText.startsWith("[JOB]") || userText.startsWith("[JOB:")) {
    const body = userText.replace(/^\[JOB(?::[a-z]+)?\]\s*/, "").trim();
    return fauxAssistantMessage(`（离线演示）后台任务结果：${body}`);
  }

  const calls: FauxContentBlock[] = [];
  if (userText.includes("汇报")) {
    calls.push(fauxToolCall("message_user", { text: "（离线演示）我先告诉你一声：马上开始处理。" }));
  }
  if (/计划|步骤/.test(userText)) {
    calls.push(
      fauxToolCall("update_plan", {
        items: [
          { id: "1", text: "理解需求", status: "completed" },
          { id: "2", text: "列出要做的事", status: "in_progress" },
          { id: "3", text: "逐项完成并汇报", status: "pending" },
        ],
        merge: false,
      }),
    );
  }
  if (userText.includes("记住")) {
    calls.push(
      fauxToolCall("memory", {
        action: "add",
        scope: "user",
        text: afterKeyword(userText, "记住"),
      }),
    );
  }
  if (userText.includes("提醒") || userText.includes("定时任务")) {
    calls.push(
      fauxToolCall("update_routine", {
        action: "create",
        in: "1h",
        prompt: afterKeyword(userText, userText.includes("定时任务") ? "定时任务" : "提醒"),
      }),
    );
  }
  if (userText.includes("运行")) {
    calls.push(fauxToolCall("bash", { command: "echo hello" }));
  }
  if (userText.includes("后台")) {
    calls.push(fauxToolCall("bash", { command: "sleep 1 && echo done", background: true, title: "离线后台演示" }));
  }
  if (userText.includes("删除")) {
    calls.push(fauxToolCall("bash", { command: "rm -rf ./tmp-demo" }));
  }
  if (userText.includes("搜索")) {
    calls.push(fauxToolCall("web_search", { query: afterKeyword(userText, "搜索") }));
  }
  if (userText.includes("子任务")) {
    calls.push(
      fauxToolCall("run_subagent", {
        task: afterKeyword(userText, "子任务"),
        ...(userText.includes("后台子任务") ? { background: true } : {}),
      }),
    );
  }
  if (userText.includes("选一个")) {
    calls.push(
      fauxToolCall("ask_user", {
        question: "你想选哪个方案？",
        options: ["方案一", "方案二", "方案三"],
      }),
    );
  }
  // Only "问<bot名>：<问题>" at the start: room turns carry prompts full of 问 (提问, 问题...).
  const botQuestion = /^问([^\s，,。！？!?；;：:]+)[：:]\s*(.+)/s.exec(userText.trim());
  if (botQuestion !== null) {
    calls.push(
      fauxToolCall("ask_bot", {
        bot: botQuestion[1] ?? "",
        message: botQuestion[2]?.trim() ?? "",
        priority: true,
      }),
    );
  }
  if (userText.includes("发文件")) {
    calls.push(
      fauxToolCall("write", { path: "demo/note.md", content: "# 离线演示\n\n这是一个示例文件。\n" }),
    );
  }
  if (userText.includes("写文件")) {
    calls.push(
      fauxToolCall("write", { path: "demo/one.txt", content: "离线演示文件一\n" }),
      fauxToolCall("write", { path: "demo/two.txt", content: "离线演示文件二\n" }),
    );
  }
  if (userText.includes("画")) {
    calls.push(fauxToolCall("generate_image", { prompt: afterKeyword(userText, "画") }));
  }
  const handoff = /交给\s*@([^\s，,。！？!?；;]+)/.exec(userText)?.[1];
  if (handoff !== undefined) {
    return fauxAssistantMessage(`（离线演示）好的，交给 @${handoff} 继续处理。`);
  }
  if (calls.length > 0) {
    return fauxAssistantMessage([fauxText("（离线演示）收到，我来处理。"), ...calls], { stopReason: "toolUse" });
  }
  return fauxAssistantMessage(`（离线演示）你说：${userText}`);
}
