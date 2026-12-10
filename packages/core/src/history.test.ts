import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, JsonObject, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendSessionNotice,
  ASK_NOTE_CUSTOM_TYPE,
  FALLBACK_REPLY_CUSTOM_TYPE,
  REACTION_NOTE_CUSTOM_TYPE,
  readHistory,
  compactionDividerId,
  USER_ATTACHMENTS_CUSTOM_TYPE,
  readLatestPlan,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  STEP_LIMIT_CUSTOM_TYPE,
} from "./history.js";
import { STEER_PREFIX } from "./steer.js";
import { sessionFilePath, sessionsDir } from "./paths.js";

const BOT = "main";

let dataDir = "";

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pibot-history-"));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function user(text: string, timestamp: number): UserMessage {
  return { role: "user", content: text, timestamp };
}

function assistant(content: AssistantMessage["content"], timestamp: number, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp,
  };
}

function toolResult(toolCallId: string, text: string, isError: boolean, timestamp: number): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    content: [{ type: "text", text }],
    isError,
    timestamp,
  };
}

function toolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

/** Write a session the same way pi does, then let readHistory re-open it (a restart). */
function writeSession(messages: Parameters<SessionManager["appendMessage"]>[0][]): string {
  const file = sessionFilePath(dataDir, BOT);
  const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
  for (const message of messages) manager.appendMessage(message);
  return file;
}

describe("history: round trip", () => {
  it("pages every equal-timestamp entry exactly once in transcript order", () => {
    writeSession([user("one", 1_000), user("two", 1_000), user("three", 1_000),
      assistant([{ type: "text", text: "four" }], 1_000)]);
    const all = readHistory({ botId: BOT, dataDir }).messages;
    let before: { createdAt: number; id: string } | undefined;
    const seen: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const page = readHistory({ botId: BOT, dataDir, limit: 1, ...(before ? { before } : {}) });
      seen.unshift(...page.messages.map((m) => m.id));
      if (!page.hasMore) break;
      const oldest = page.messages[0]!;
      before = { createdAt: oldest.createdAt, id: oldest.id };
    }
    expect(seen).toEqual(all.map((m) => m.id));
  });

  it("restores an uploaded audio attachment and its size after a reload", () => {
    const manager = SessionManager.open(sessionFilePath(dataDir, BOT), sessionsDir(dataDir), dataDir);
    const attachment = { kind: "audio", url: "/api/v1/media/voice.ogg", name: "voice.ogg", mimeType: "audio/ogg", size: 1234 };
    manager.appendCustomEntry(USER_ATTACHMENTS_CUSTOM_TYPE, { attachments: [attachment] });
    manager.appendMessage(user("听一下", 1_000));
    manager.appendMessage(assistant([{ type: "text", text: "收到了" }], 2_000));

    expect(readHistory({ botId: BOT, dataDir }).messages[0]?.attachments).toEqual([attachment]);
  });

  it("returns an empty page when the bot has never spoken", () => {
    expect(readHistory({ botId: BOT, dataDir })).toEqual({ messages: [], tools: [], hasMore: false });
  });

  it("reads messages and tool calls back from the JSONL file", () => {
    writeSession([
      user("你好", 1_000),
      assistant([{ type: "text", text: "查一下" }, toolCall("c1", "bash", { command: "ls -la" })], 2_000, "toolUse"),
      toolResult("c1", "a\nb", false, 3_000),
      assistant([{ type: "text", text: "做完了" }], 4_000),
    ]);

    const page = readHistory({ botId: BOT, dataDir });
    expect(page.hasMore).toBe(false);
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "你好"],
      ["assistant", "查一下"],
      ["assistant", "做完了"],
    ]);
    expect(page.messages.map((message) => message.createdAt)).toEqual([1_000, 2_000, 4_000]);
    expect(page.tools).toHaveLength(1);
    expect(page.tools[0]).toMatchObject({
      id: "c1",
      botId: BOT,
      name: "bash",
      class: "activity",
      summary: "bash: ls -la",
      status: "ok",
      output: "a\nb",
      startedAt: 2_000,
      endedAt: 3_000,
    });
    expect(page.tools[0]?.intent).toBeUndefined();
    // The tool is anchored on the assistant message that requested it.
    expect(page.tools[0]?.messageId).toBe(page.messages[1]?.id);
    // Ids are pi's entry ids, so they survive a restart.
    expect(page.messages[0]?.id).not.toBe("");
  });

  it("restores a model-written title as intent", () => {
    writeSession([
      user("测一下", 1_000),
      assistant([{ type: "text", text: "跑" }, toolCall("c1", "bash", { command: "pnpm test", title: "跑一遍测试" })], 2_000, "toolUse"),
      toolResult("c1", "ok", false, 3_000),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.tools[0]).toMatchObject({
      name: "bash",
      summary: "bash: pnpm test",
      intent: "跑一遍测试",
      status: "ok",
    });
  });

  it("rebuilds message_user bubbles with stable ids and no tool entry", () => {
    writeSession([
      user("开始", 1_000),
      assistant(
        [
          { type: "text", text: "我来处理" },
          toolCall("say-1", "message_user", { text: "先说一声" }),
          toolCall("say-2", "message_user", { text: "阶段完成" }),
        ],
        2_000,
        "toolUse",
      ),
      toolResult("say-1", "已发送", false, 2_100),
      toolResult("say-2", "已发送", false, 2_200),
    ]);

    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.id, message.text])).toEqual([
      [page.messages[0]?.id, "开始"],
      [page.messages[1]?.id, "我来处理"],
      ["say:say-1", "先说一声"],
      ["say:say-2", "阶段完成"],
    ]);
    expect(page.tools).toEqual([]);
  });

  it("stamps inbound bot fences and ASK follow-ups as origin bot", () => {
    writeSession([
      user("[来自 Alice 的消息]\n你好", 1_000),
      assistant([{ type: "text", text: "收到" }], 2_000),
      user("[ASK] Bob 回复了你的问题「在吗」：\n在的", 3_000),
      assistant([{ type: "text", text: "Bob 说在" }], 4_000),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.origin, message.text])).toEqual([
      ["bot", "[来自 Alice 的消息]\n你好"],
      [undefined, "收到"],
      ["bot", "[ASK] Bob 回复了你的问题「在吗」：\n在的"],
      [undefined, "Bob 说在"],
    ]);
  });

  it("hides a successful-ask fallback that the thread already shows", () => {
    const file = writeSession([user("问一下", 1_000)]);
    const manager = SessionManager.open(file);
    manager.appendCustomEntry(FALLBACK_REPLY_CUSTOM_TYPE, {
      text: "Bob 回复了你的问题「在吗」：\n在的，这是一篇很长的报告",
    });
    manager.appendCustomEntry(FALLBACK_REPLY_CUSTOM_TYPE, {
      text: "Bob 没有回复你的问题「在吗」",
    });
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "问一下"],
      ["system", "Bob 没有回复你的问题「在吗」"],
    ]);
  });

  it("keeps origin bot when the session file stored the owner's date stamp in front", () => {
    writeSession([
      user("[2026-11-06 周五 17:20]\n[来自 Alice 的消息]\n你好", 1_000),
      assistant([{ type: "text", text: "收到" }], 2_000),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.origin, message.text])).toEqual([
      ["bot", "[来自 Alice 的消息]\n你好"],
      [undefined, "收到"],
    ]);
  });

  it("hides ask_note custom messages from the target's history", () => {
    const file = sessionFilePath(dataDir, BOT);
    const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
    manager.appendMessage(user("先说一句", 1_000));
    manager.appendCustomMessageEntry(ASK_NOTE_CUSTOM_TYPE, "[来自 Alice 的消息]\n谢谢", false);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.origin, message.text])).toEqual([
      [undefined, "先说一句"],
    ]);
  });

  it("keeps the compaction divider after a reload, with the live event's id", () => {
    const file = sessionFilePath(dataDir, BOT);
    const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
    const first = manager.appendMessage(user("很长的对话", 1_000));
    manager.appendCompaction("summary", first, 52_300);
    manager.appendMessage(user("接着说", 2_000));
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "很长的对话"],
      ["system", "上下文已压缩：压缩前约 52k tokens"],
      ["user", "接着说"],
    ]);
    expect(page.messages[1]?.id).toBe(compactionDividerId(first));
  });

  it("keeps reaction notes in the context but out of the chat", () => {
    const file = sessionFilePath(dataDir, BOT);
    const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
    manager.appendMessage(user("先说一句", 1_000));
    manager.appendCustomMessageEntry(REACTION_NOTE_CUSTOM_TYPE, "[表情回应] 用户对你的消息点了 👍", false);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => message.text)).toEqual(["先说一句"]);
  });

  it("rebuilds ask_bot outgoing bubbles and keeps the tool entry", () => {
    writeSession([
      user("去问 Bob", 1_000),
      assistant(
        [
          { type: "text", text: "我去问" },
          toolCall("a1", "ask_bot", { bot: "bob", message: "在吗" }),
        ],
        2_000,
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "a1",
        toolName: "ask_bot",
        content: [{ type: "text", text: "已发出" }],
        isError: false,
        timestamp: 2_100,
      },
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.id, message.origin, message.fromBotId, message.text])).toEqual([
      [page.messages[0]?.id, undefined, undefined, "去问 Bob"],
      [page.messages[1]?.id, undefined, undefined, "我去问"],
      ["ask-out:a1", "bot", "bob", "在吗"],
    ]);
    expect(page.tools[0]).toMatchObject({ name: "ask_bot", summary: "询问 bob" });
  });

  it("does not bring back a NO_REPLY answer to a job or wakeup", () => {
    writeSession([
      user("[JOB:done] 部署任务 结束（成功）", 1),
      assistant([{ type: "text", text: "NO_REPLY" }], 2),
      user("[JOB:watch] 部署任务（id）仍在运行，有新输出：", 2_500),
      assistant([{ type: "text", text: "NO_REPLY" }], 2_600),
      user("[WAKEUP] 检查一下", 3),
      assistant([{ type: "text", text: "NO_REPLY。" }], 4),
      user("在吗", 5),
      assistant([{ type: "text", text: "在的" }], 6),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => message.text)).toEqual(["在吗", "在的"]);
  });

  it("hides job and wakeup follow-ups that carry the date stamp", () => {
    writeSession([
      user("[2026-11-07 周六 21:19]\n[JOB:done] 子任务 结束（成功，用时 3 分钟）\n结果：全部通过", 1),
      assistant([{ type: "text", text: "子任务做完了，全部通过。" }], 2),
      user("[2026-11-07 周六 21:30]\n[WAKEUP] 检查一下", 3),
      assistant([{ type: "text", text: "NO_REPLY" }], 4),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.role, message.text])).toEqual([
      ["assistant", "子任务做完了，全部通过。"],
    ]);
  });

  it("brings back a job or wakeup turn's replies with their lane, as the live stream sent them", () => {
    const file = writeSession([
      user("[JOB:done] 部署 结束（成功，用时 2 分钟）\nok", 1),
      assistant([{ type: "text", text: "后台任务「部署」已完成（成功，用时 2 分钟）：ok" }], 2),
      user("[WAKEUP] 检查一下", 3),
      assistant([{ type: "text", text: "检查过了" }], 4),
      user("在吗", 5),
      assistant([{ type: "text", text: "在的" }], 6),
      user("[JOB:done] 构建 结束（成功，用时 1 分钟）", 7),
    ]);
    SessionManager.open(file).appendCustomEntry(FALLBACK_REPLY_CUSTOM_TYPE, { text: "后台任务「构建」已完成（成功，用时 1 分钟）" });
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.role, message.origin, message.text])).toEqual([
      ["assistant", "job", "后台任务「部署」已完成（成功，用时 2 分钟）：ok"],
      ["assistant", "wakeup", "检查过了"],
      ["user", undefined, "在吗"],
      ["assistant", undefined, "在的"],
      ["system", "job", "后台任务「构建」已完成（成功，用时 1 分钟）"],
    ]);
  });

  it("hides group-chat turns that share the bot's private session file", () => {
    writeSession([
      user("私下说", 1),
      assistant([{ type: "text", text: "收到" }], 2),
      user("[群聊消息 · 用户]\n大家好", 3),
      assistant([{ type: "text", text: "群里见" }], 4),
      user("[2026-11-04 周三 10:05]\n[群聊设定]\n房间：测试\n\n[群聊消息 · 用户]\n还有人吗", 4_500),
      assistant([{ type: "text", text: "我在群里" }], 4_600),
      user(
        "[2026-11-09 周日 21:05 · 群聊]\n（你这轮还没在群里说话：把结果用一两句话写进回复。确实不用说，就只回复 NO_REPLY。）",
        4_700,
      ),
      assistant([{ type: "text", text: "查到了" }], 4_800),
      user("还在吗", 5),
      assistant([{ type: "text", text: "在" }], 6),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => message.text)).toEqual(["私下说", "收到", "还在吗", "在"]);
  });

  it("keeps message_user bubbles from a group turn in the private transcript", () => {
    writeSession([
      user("私下说", 1),
      assistant([{ type: "text", text: "收到" }], 2),
      user("[群聊消息 · 用户]\n大家好", 3),
      assistant(
        [
          { type: "text", text: "群里见" },
          toolCall("say-1", "message_user", { text: "私聊补一句" }),
        ],
        4,
        "toolUse",
      ),
      toolResult("say-1", "已发送", false, 4_100),
      user("还在吗", 5),
      assistant([{ type: "text", text: "在" }], 6),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => [message.id === "say:say-1" ? message.id : "", message.text])).toEqual([
      ["", "私下说"],
      ["", "收到"],
      ["say:say-1", "私聊补一句"],
      ["", "还在吗"],
      ["", "在"],
    ]);
    expect(page.tools).toEqual([]);
  });

  it("keeps a private ask_bot bubble from a group turn after a reload", () => {
    writeSession([
      user("[群聊消息 · 用户]\n问一下队友", 1),
      assistant([toolCall("ask-room", "ask_bot", { bot: "researcher", message: "查到什么？", priority: true })], 2, "toolUse"),
      toolResult("ask-room", "已发送", false, 3),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages).toEqual([expect.objectContaining({
      id: "ask-out:ask-room", role: "assistant", text: "查到什么？", origin: "bot", fromBotId: "researcher",
    })]);
    expect(page.tools).toEqual([]);
  });

  it("does not show message_room as a private bubble or tool card", () => {
    writeSession([
      user("去群里说一声", 1),
      assistant(
        [
          { type: "text", text: "好" },
          toolCall("r1", "message_room", { room: "team", text: "群里见" }),
        ],
        2,
        "toolUse",
      ),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.map((message) => message.text)).toEqual(["去群里说一声", "好"]);
    expect(page.tools).toEqual([]);
  });

  it("brings back the stored image of a user message after a reload, and only on that message", () => {
    const file = sessionFilePath(dataDir, BOT);
    const manager = SessionManager.open(file, sessionsDir(dataDir), dataDir);
    const photo = { kind: "image", url: "/api/media/abc.png", name: "猫.png", mimeType: "image/png" };
    manager.appendCustomEntry(USER_ATTACHMENTS_CUSTOM_TYPE, { attachments: [photo] });
    manager.appendMessage({
      role: "user",
      content: [
        { type: "text", text: "看看这张\n[Image: original 4000x3000, displayed at 2000x1500.]" },
        { type: "image", data: "BBBB", mimeType: "image/png" },
      ],
      timestamp: 1,
    });
    manager.appendMessage(assistant([{ type: "text", text: "是只猫" }], 2));
    manager.appendMessage(user("没有图的一句", 3));
    // A broken entry is ignored, not shown.
    manager.appendCustomEntry(USER_ATTACHMENTS_CUSTOM_TYPE, { attachments: "nope" });
    manager.appendMessage(user("还是没有图", 4));

    const page = readHistory({ botId: BOT, dataDir });
    const users = page.messages.filter((message) => message.role === "user");
    expect(users.map((message) => message.text)).toEqual(["看看这张", "没有图的一句", "还是没有图"]);
    expect(users[0]?.attachments).toEqual([photo]);
    expect(users[1]?.attachments).toBeUndefined();
    expect(users[2]?.attachments).toBeUndefined();
  });

  it("survives a restart (second reader sees the same ids)", () => {
    writeSession([user("第一句", 1_000), assistant([{ type: "text", text: "第二句" }], 2_000)]);
    const first = readHistory({ botId: BOT, dataDir });
    const second = readHistory({ botId: BOT, dataDir });
    expect(second).toEqual(first);
    expect(second.messages).toHaveLength(2);
  });

  it("invalidates the cached snapshot after a transcript write", () => {
    writeSession([user("第一句", 1_000), assistant([{ type: "text", text: "初始回复" }], 1_500)]);
    expect(readHistory({ botId: BOT, dataDir }).messages.map((message) => message.text)).toEqual([
      "第一句",
      "初始回复",
    ]);

    writeSession([assistant([{ type: "text", text: "新增回复" }], 2_000)]);
    expect(readHistory({ botId: BOT, dataDir }).messages.map((message) => message.text)).toEqual([
      "第一句",
      "初始回复",
      "新增回复",
    ]);
  });

  it("maps an errored tool result to error", () => {
    writeSession([
      user("跑", 1_000),
      assistant([toolCall("c1", "bash", { command: "false" })], 2_000, "toolUse"),
      toolResult("c1", "exit 1", true, 3_000),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.tools[0]?.status).toBe("error");
  });

  it("attaches generate_image details onto the assistant message of that turn", () => {
    writeSession([
      user("画一只猫", 1_000),
      assistant(
        [{ type: "text", text: "（离线演示）收到，我来处理。" }, toolCall("c1", "generate_image", { prompt: "一只猫" })],
        2_000,
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "generate_image",
        content: [{ type: "text", text: "已生成图片：/api/v1/media/cat.png" }],
        details: {
          attachment: { kind: "image", url: "/api/v1/media/cat.png", name: "cat.png", mimeType: "image/png" },
        },
        isError: false,
        timestamp: 3_000,
      },
      assistant([{ type: "text", text: "（离线演示）好的，图已经画好。" }], 4_000),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    const withImages = page.messages.filter((message) => (message.attachments?.length ?? 0) > 0);
    expect(withImages).toHaveLength(1);
    expect(withImages[0]?.id).toBe(page.messages[1]?.id);
    expect(withImages[0]?.attachments).toEqual([
      { kind: "image", url: "/api/v1/media/cat.png", name: "cat.png", mimeType: "image/png" },
    ]);
    expect(page.messages[2]?.attachments).toBeUndefined();
  });

  it("restores every generated attachment from the new array detail", () => {
    writeSession([
      user("画两张", 1_000),
      assistant([toolCall("c1", "generate_image", { prompt: "两张猫" })], 2_000, "toolUse"),
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "generate_image",
        content: [{ type: "text", text: "已生成 2 张图片" }],
        details: {
          attachments: [
            { kind: "image", url: "/api/v1/media/a.png" },
            { kind: "image", url: "/api/v1/media/b.png" },
            { kind: "image", url: "/api/v1/media/a.png" },
          ],
        },
        isError: false,
        timestamp: 3_000,
      },
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages[1]?.attachments).toEqual([
      { kind: "image", url: "/api/v1/media/a.png" },
      { kind: "image", url: "/api/v1/media/b.png" },
    ]);
  });

  it("marks an interrupted tool call (no result) as cancelled", () => {
    writeSession([
      user("跑", 1_000),
      assistant([toolCall("c1", "bash", { command: "sleep 100" })], 2_000, "aborted"),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.tools[0]?.status).toBe("cancelled");
    expect(page.tools[0]?.endedAt).toBe(2_000);
  });

  it("truncates long tool output", () => {
    writeSession([
      user("跑", 1_000),
      assistant([toolCall("c1", "bash", { command: "yes" })], 2_000, "toolUse"),
      toolResult("c1", "x".repeat(9_000), false, 3_000),
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.tools[0]?.output?.length).toBe(4_000);
  });
});

describe("history: pagination", () => {
  function seed(): void {
    writeSession([
      user("m1", 1_000),
      assistant([{ type: "text", text: "a1" }], 2_000),
      user("m2", 3_000),
      assistant([{ type: "text", text: "a2" }], 4_000),
      user("m3", 5_000),
      assistant([{ type: "text", text: "a3" }], 6_000),
    ]);
  }

  it("returns the newest page first with hasMore", () => {
    seed();
    const page = readHistory({ botId: BOT, dataDir, limit: 2 });
    expect(page.messages.map((message) => message.text)).toEqual(["m3", "a3"]);
    expect(page.hasMore).toBe(true);
  });

  it("walks backwards with before", () => {
    seed();
    const first = readHistory({ botId: BOT, dataDir, limit: 2 });
    const oldest = first.messages[0];
    if (oldest === undefined) throw new Error("expected a page");
    expect(oldest.createdAt).toBe(5_000);
    const second = readHistory({ botId: BOT, dataDir, limit: 2, before: oldest.createdAt });
    expect(second.messages.map((message) => message.text)).toEqual(["m2", "a2"]);
    expect(second.hasMore).toBe(true);
    const secondOldest = second.messages[0];
    if (secondOldest === undefined) throw new Error("expected a second page");
    const third = readHistory({ botId: BOT, dataDir, limit: 2, before: secondOldest.createdAt });
    expect(third.messages.map((message) => message.text)).toEqual(["m1", "a1"]);
    expect(third.hasMore).toBe(false);
  });

  it("keeps tools only for the page's messages", () => {
    writeSession([
      user("m1", 1_000),
      assistant([toolCall("c1", "bash", { command: "one" })], 2_000, "toolUse"),
      toolResult("c1", "ok", false, 2_500),
      user("m2", 3_000),
      assistant([toolCall("c2", "bash", { command: "two" })], 4_000, "toolUse"),
      toolResult("c2", "ok", false, 4_500),
    ]);
    // Tool-only assistant messages are kept (empty text) so the folded tool list
    // has an anchor; the page therefore ends with ["m2", ""].
    const page = readHistory({ botId: BOT, dataDir, limit: 2 });
    expect(page.messages.map((message) => message.text)).toEqual(["m2", ""]);
    expect(page.tools.map((tool) => tool.id)).toEqual(["c2"]);
  });

  it("clamps the limit", () => {
    seed();
    expect(readHistory({ botId: BOT, dataDir, limit: 0 }).messages).toHaveLength(1);
    expect(readHistory({ botId: BOT, dataDir, limit: 10_000 }).messages).toHaveLength(6);
    expect(DEFAULT_HISTORY_LIMIT).toBe(50);
    expect(MAX_HISTORY_LIMIT).toBe(200);
  });
});

describe("history: plan and steer prefix", () => {
  it("restores the latest successful update_plan", () => {
    const items = [
      { text: "查日志", status: "done" },
      { text: "修 bug", status: "in_progress" },
    ];
    const restored = [
      { id: "1", text: "查日志", status: "completed" },
      { id: "2", text: "修 bug", status: "in_progress" },
    ];
    writeSession([
      user("开始", 1_000),
      assistant([toolCall("p1", "update_plan", { items })], 2_000, "toolUse"),
      { ...toolResult("p1", "已更新计划（2 项）", false, 3_000), toolName: "update_plan" },
    ]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.plan).toEqual(restored);
    expect(readLatestPlan({ botId: BOT, dataDir })).toEqual(restored);
  });

  it("replays merge=true update_plan calls onto the previous list", () => {
    writeSession([
      user("开始", 1_000),
      assistant(
        [
          toolCall("p1", "update_plan", {
            items: [
              { id: "a", text: "查日志", status: "completed" },
              { id: "b", text: "修 bug", status: "in_progress" },
              { id: "c", text: "发版", status: "pending" },
            ],
            merge: false,
          }),
        ],
        2_000,
        "toolUse",
      ),
      { ...toolResult("p1", "已更新计划（3 项）", false, 3_000), toolName: "update_plan" },
      assistant(
        [
          toolCall("p2", "update_plan", {
            items: [
              { id: "b", text: "修 bug", status: "completed" },
              { id: "c", text: "发版", status: "in_progress" },
            ],
            merge: true,
          }),
        ],
        4_000,
        "toolUse",
      ),
      { ...toolResult("p2", "已更新计划（3 项）", false, 5_000), toolName: "update_plan" },
    ]);
    expect(readLatestPlan({ botId: BOT, dataDir })).toEqual([
      { id: "a", text: "查日志", status: "completed" },
      { id: "b", text: "修 bug", status: "completed" },
      { id: "c", text: "发版", status: "in_progress" },
    ]);
  });

  it("does not restore a finished plan", () => {
    const items = [
      { id: "a", text: "查日志", status: "completed" },
      { id: "b", text: "修 bug", status: "cancelled" },
    ];
    writeSession([
      user("开始", 1_000),
      assistant([toolCall("p1", "update_plan", { items })], 2_000, "toolUse"),
      { ...toolResult("p1", "已更新计划（2 项）", false, 3_000), toolName: "update_plan" },
    ]);
    expect(readLatestPlan({ botId: BOT, dataDir })).toBeUndefined();
  });

  it("drops a plan left untouched for three owner messages", () => {
    const items = [{ id: "a", text: "修 bug", status: "in_progress" }];
    const plan = [
      user("开始", 1_000),
      assistant([toolCall("p1", "update_plan", { items })], 2_000, "toolUse"),
      { ...toolResult("p1", "已更新计划（1 项）", false, 3_000), toolName: "update_plan" },
    ];
    writeSession([...plan, user("一", 4_000), user("二", 5_000)]);
    expect(readLatestPlan({ botId: BOT, dataDir })).toEqual(items);
    writeSession([...plan, user("一", 4_000), user("二", 5_000), user("三", 6_000)]);
    expect(readLatestPlan({ botId: BOT, dataDir })).toBeUndefined();
  });

  it("strips the steer prefix from stored user text", () => {
    writeSession([user(`${STEER_PREFIX}改用 JWT`, 1_000), assistant([{ type: "text", text: "好" }], 2_000)]);
    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages[0]?.text).toBe("改用 JWT");
    expect(page.messages[0]?.text.includes("用户插话")).toBe(false);
  });
});

describe("history: system notices", () => {
  it("returns undefined when the bot has no transcript yet", () => {
    expect(appendSessionNotice({ botId: BOT, dataDir, text: "上一轮回复因服务重启被中断。" })).toBeUndefined();
    expect(readHistory({ botId: BOT, dataDir }).messages).toEqual([]);
  });

  it("renders an appended notice once as a system message", () => {
    writeSession([user("你好", 1_000), assistant([{ type: "text", text: "在" }], 2_000)]);

    const entryId = appendSessionNotice({ botId: BOT, dataDir, text: "上一轮回复因服务重启被中断。" });
    expect(entryId).toBeDefined();

    const page = readHistory({ botId: BOT, dataDir });
    const notices = page.messages.filter((message) => message.role === "system");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ id: entryId, botId: BOT, text: "上一轮回复因服务重启被中断。" });
    expect(page.messages.map((message) => message.role)).toEqual(["user", "assistant", "system"]);

    // The notice is stored as a custom entry: visible, but not part of the model context.
    const manager = SessionManager.open(sessionFilePath(dataDir, BOT));
    const entry = manager.getEntry(entryId ?? "");
    expect(entry?.type).toBe("custom");
  });

  it("does not feed the notice back into the model context", () => {
    writeSession([user("你好", 1_000), assistant([{ type: "text", text: "在" }], 2_000)]);
    appendSessionNotice({ botId: BOT, dataDir, text: "上一轮回复因服务重启被中断。" });
    const manager = SessionManager.open(sessionFilePath(dataDir, BOT));
    const context = manager.buildSessionContext();
    expect(context.messages.some((message) => message.role === "system")).toBe(false);
    expect(context.messages).toHaveLength(2);
  });

  it("renders a step-limit entry as the final assistant message", () => {
    const file = writeSession([
      user("继续", 1_000),
      assistant([toolCall("c1", "bash", { command: "pnpm test" })], 2_000, "toolUse"),
    ]);
    const manager = SessionManager.open(file);
    const entryId = manager.appendCustomEntry(STEP_LIMIT_CUSTOM_TYPE, {
      text: "这次步骤用完了，还没做完。回复「继续」我接着做。",
    });

    const page = readHistory({ botId: BOT, dataDir });
    expect(page.messages.at(-1)).toMatchObject({
      id: entryId,
      botId: BOT,
      role: "assistant",
      text: "这次步骤用完了，还没做完。回复「继续」我接着做。",
    });
    const context = SessionManager.open(file).buildSessionContext();
    expect(context.messages.some((message) => message.role === "assistant" && message.content.some(
      (block) => block.type === "text" && block.text.includes("步骤用完了"),
    ))).toBe(false);
  });
});
