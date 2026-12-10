import { describe, expect, it } from "vitest";
import type { BotView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import {
  botMessageDirection,
  conversationWithPeer,
  groupBotThreads,
  lastVisibleMessage,
  stripBotThreadWrappers,
  type DisplayRow,
} from "./botThread.js";

const bots: BotView[] = [
  { id: "bot-self", name: "管家 Bot", state: "idle", activeJobs: 0 },
  { id: "bot-coder", name: "代码工人 Bot", state: "idle", activeJobs: 0 },
];

function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role" | "text">): ChatMessage {
  return {
    botId: "bot-self",
    createdAt: 1,
    ...partial,
  };
}

function row(message: ChatMessage) {
  return { message, tools: [] };
}

function threadOf(rows: DisplayRow[]) {
  return rows.filter((item) => item.kind === "thread");
}

describe("stripBotThreadWrappers", () => {
  it("strips inbound fences and ASK reply wrappers", () => {
    expect(stripBotThreadWrappers("[来自 Alice 的消息]\n你好")).toBe("你好");
    expect(stripBotThreadWrappers("[ASK] 代码工人 Bot 回复了你的问题「请检查」：\n没问题")).toBe("没问题");
    expect(stripBotThreadWrappers("[ASK] 代码工人 Bot 没有回复你的问题「在吗」")).toBe(
      "代码工人 Bot 没有回复你的问题「在吗」",
    );
  });
});

describe("groupBotThreads", () => {
  it("folds consecutive same-peer bot messages and absorbs the inbound reply", () => {
    const rows = groupBotThreads(
      [
        row(msg({ id: "u1", role: "user", text: "去问一下", origin: "human" })),
        row(msg({ id: "a1", role: "assistant", text: "好的" })),
        row(
          msg({
            id: "in1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[来自 代码工人 Bot 的消息]\n请检查构建脚本",
          }),
        ),
        row(msg({ id: "a2", role: "assistant", text: "检查完了，没问题" })),
        row(msg({ id: "a3", role: "assistant", text: "他检查完了" })),
      ],
      bots,
    );
    expect(rows.map((item) => item.kind)).toEqual(["message", "message", "thread", "message"]);
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.peerName).toBe("代码工人 Bot");
    expect(threadRow?.kind === "thread" && threadRow.thread.items.map((item) => [item.speaker, item.text])).toEqual([
      ["peer", "请检查构建脚本"],
      ["self", "检查完了，没问题"],
    ]);
  });

  it("keeps attachments on the folded bot message", () => {
    const photo = {
      kind: "image" as const,
      url: "/api/v1/media/cat.png",
      name: "猫.png",
      mimeType: "image/png",
    };
    const rows = groupBotThreads(
      [
        row(
          msg({
            id: "in1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[来自 代码工人 Bot 的消息]\n看图",
            attachments: [photo],
          }),
        ),
      ],
      bots,
    );
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.items[0]?.attachments).toEqual([photo]);
  });

  it("keeps ask-out plus ASK follow-up in one thread and does not absorb the user-facing reply", () => {
    const rows = groupBotThreads(
      [
        row(msg({ id: "u1", role: "user", text: "让代码工人看一下", origin: "human" })),
        row(msg({ id: "a1", role: "assistant", text: "我去问" })),
        row(
          msg({
            id: "ask-out:a1",
            role: "assistant",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "请检查构建脚本",
          }),
        ),
        row(
          msg({
            id: "ask1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[ASK] 代码工人 Bot 回复了你的问题「请检查构建脚本」：\n没问题",
          }),
        ),
        row(msg({ id: "a2", role: "assistant", text: "他检查完了，没有问题" })),
      ],
      bots,
    );
    expect(rows.map((item) => item.kind)).toEqual(["message", "message", "thread", "message"]);
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.items.map((item) => [item.speaker, item.text])).toEqual([
      ["self", "请检查构建脚本"],
      ["peer", "没问题"],
    ]);
  });

  it("reads an ask-out as self and the peer's answer as peer, in the order they happened", () => {
    const rows = groupBotThreads(
      [
        row(msg({ id: "u1", role: "user", text: "让代码工人看一下构建脚本。", origin: "human", createdAt: 1 })),
        row(msg({ id: "a1", role: "assistant", text: "好的，我去问代码工人。", createdAt: 2 })),
        row(
          msg({
            id: "ask-out:a1",
            role: "assistant",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "请检查一下构建脚本里的缓存目录。",
            createdAt: 3,
          }),
        ),
        row(
          msg({
            id: "ask1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[ASK] 代码工人 Bot 回复了你的问题「请检查一下构建脚本里的缓存目录。」：\n检查完了：构建脚本没有问题。",
            createdAt: 4,
          }),
        ),
        row(msg({ id: "a2", role: "assistant", text: "他检查完了，没有问题。", createdAt: 5 })),
      ],
      bots,
    );
    // One thread row in place of the exchange, keeping its order: our ask, then their answer.
    expect(rows.map((item) => (item.kind === "message" ? item.message.id : item.thread.id))).toEqual([
      "u1",
      "a1",
      "thread:bot-coder:ask-out:a1",
      "a2",
    ]);
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.items.map((item) => [item.speaker, item.text])).toEqual([
      ["self", "请检查一下构建脚本里的缓存目录。"],
      ["peer", "检查完了：构建脚本没有问题。"],
    ]);
    expect(threadRow?.kind === "thread" && threadRow.thread.pending).toBeUndefined();
  });

  it("tells an ask-out from a peer message with one direction rule", () => {
    const askOut = msg({
      id: "ask-out:a1",
      role: "assistant",
      origin: "bot",
      fromBotId: "bot-coder",
      text: "请检查构建脚本",
    });
    expect(botMessageDirection(askOut)).toBe("ask-out");
    const inbound = msg({
      id: "in1",
      role: "user",
      origin: "bot",
      fromBotId: "bot-coder",
      text: "[来自 代码工人 Bot 的消息]\n看完了",
    });
    expect(botMessageDirection(inbound)).toBe("peer");
    const owner = msg({ id: "u1", role: "user", text: "你好", origin: "human" });
    expect(botMessageDirection(owner)).toBeUndefined();
  });

  it("starts a new segment when the peer changes", () => {
    const rows = groupBotThreads(
      [
        row(msg({ id: "in1", role: "user", origin: "bot", fromBotId: "bot-coder", text: "来自代码工人" })),
        row(msg({ id: "in2", role: "user", origin: "bot", fromBotId: "other", text: "来自别人" })),
      ],
      bots,
    );
    expect(threadOf(rows)).toHaveLength(2);
  });

  it("keeps each wrap in time order and opens the full peer conversation from any of them", () => {
    const rows = groupBotThreads(
      [
        row(
          msg({
            id: "in1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[来自 代码工人 Bot 的消息]\n第一句",
          }),
        ),
        row(msg({ id: "sys", role: "system", text: "已停止" })),
        row(
          msg({
            id: "in2",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[来自 代码工人 Bot 的消息]\n第二句",
          }),
        ),
      ],
      bots,
    );
    expect(rows.map((item) => item.kind)).toEqual(["thread", "message", "thread"]);
    expect(threadOf(rows).map((item) => (item.kind === "thread" ? item.thread.items.map((line) => line.text) : []))).toEqual([
      ["第一句"],
      ["第二句"],
    ]);
    expect(conversationWithPeer(rows, "bot-coder")?.items.map((item) => item.text)).toEqual(["第一句", "第二句"]);
  });

  it("splits wraps when the owner is spoken to between a question and its reply", () => {
    const rows = groupBotThreads(
      [
        row(
          msg({
            id: "ask-out:a1",
            role: "assistant",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "请检查构建脚本",
          }),
        ),
        row(msg({ id: "a1", role: "assistant", text: "我先跟你说一声" })),
        row(
          msg({
            id: "ask1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[ASK] 代码工人 Bot 回复了你的问题「请检查构建脚本」：\n没问题",
          }),
        ),
      ],
      bots,
    );
    expect(rows.map((item) => (item.kind === "message" ? item.message.id : item.thread.id))).toEqual([
      "thread:bot-coder:ask-out:a1",
      "a1",
      "thread:bot-coder:ask1",
    ]);
    expect(rows[0]?.kind === "thread" && rows[0].thread.pending).toBeUndefined();
    expect(conversationWithPeer(rows, "bot-coder")?.items.map((item) => item.text)).toEqual([
      "请检查构建脚本",
      "没问题",
    ]);
  });

  it("keeps the ask ack notice out of the way so the question and its reply share a thread", () => {
    const rows = groupBotThreads(
      [
        row(msg({ id: "u1", role: "user", text: "让代码工人看一下", origin: "human" })),
        row(
          msg({
            id: "ask-out:a1",
            role: "assistant",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "请检查构建脚本",
          }),
        ),
        row(msg({ id: "ack", role: "system", text: "已发给 代码工人 Bot，等它回复" })),
        row(
          msg({
            id: "ask1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[ASK] 代码工人 Bot 回复了你的问题「请检查构建脚本」：\n没问题",
          }),
        ),
      ],
      bots,
    );
    expect(rows.map((item) => item.kind)).toEqual(["message", "thread"]);
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.items.map((item) => [item.speaker, item.text])).toEqual([
      ["self", "请检查构建脚本"],
      ["peer", "没问题"],
    ]);
    expect(threadRow?.kind === "thread" && threadRow.thread.pending).toBeUndefined();
  });

  it("drops the successful-ask fallback dump the thread already contains", () => {
    const rows = groupBotThreads(
      [
        row(
          msg({
            id: "ask-out:a1",
            role: "assistant",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "请检查构建脚本",
          }),
        ),
        row(
          msg({
            id: "ask1",
            role: "user",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "[ASK] 代码工人 Bot 回复了你的问题「请检查构建脚本」：\n没问题",
          }),
        ),
        row(
          msg({
            id: "dump",
            role: "system",
            text: "代码工人 Bot 回复了你的问题「请检查构建脚本」：\n没问题",
          }),
        ),
      ],
      bots,
    );
    expect(rows.map((item) => item.kind)).toEqual(["thread"]);
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.items.map((item) => item.text)).toEqual([
      "请检查构建脚本",
      "没问题",
    ]);
  });

  it("hides a successful-ask dump even when it is not next to a thread", () => {
    const rows = groupBotThreads(
      [
        row(msg({ id: "u1", role: "user", text: "你好", origin: "human" })),
        row(
          msg({
            id: "dump",
            role: "system",
            text: "视频下载调研 回复了你的问题「第一件事」：\n做完了",
          }),
        ),
      ],
      bots,
    );
    expect(rows.map((item) => item.kind)).toEqual(["message"]);
    expect(rows[0]?.kind === "message" && rows[0].message.id).toBe("u1");
  });

  it("marks an ask-out thread as pending until the peer answers", () => {
    const rows = groupBotThreads(
      [
        row(
          msg({
            id: "ask-out:a1",
            role: "assistant",
            origin: "bot",
            fromBotId: "bot-coder",
            text: "请检查构建脚本",
          }),
        ),
        row(msg({ id: "ack", role: "system", text: "已发给 代码工人 Bot，等它回复" })),
      ],
      bots,
    );
    const [threadRow] = threadOf(rows);
    expect(threadRow?.kind === "thread" && threadRow.thread.pending).toBe(true);
  });
});

describe("lastVisibleMessage", () => {
  it("returns the last owner-facing line, never a bot-to-bot exchange", () => {
    const messages = [
      msg({ id: "u1", role: "user", text: "你们俩聊两句", origin: "human", createdAt: 1 }),
      msg({ id: "a1", role: "assistant", text: "我去问问", createdAt: 2 }),
      msg({
        id: "ask-out:a1",
        role: "assistant",
        origin: "bot",
        fromBotId: "bot-coder",
        text: "你平时接哪种活？",
        createdAt: 3,
      }),
      msg({ id: "ack", role: "system", text: "已发给 代码工人 Bot，等它回复", createdAt: 4 }),
      msg({
        id: "ask1",
        role: "user",
        origin: "bot",
        fromBotId: "bot-coder",
        text: "[ASK] 代码工人 Bot 回复了你的问题「你平时接哪种活？」：\n我接提醒和盯梢",
        createdAt: 5,
      }),
    ];
    expect(lastVisibleMessage(messages)?.text).toBe("我去问问");
    const answered = [...messages, msg({ id: "a2", role: "assistant", text: "它说接提醒", createdAt: 6 })];
    expect(lastVisibleMessage(answered)?.text).toBe("它说接提醒");
    expect(lastVisibleMessage([msg({ id: "only", role: "system", text: "重启完成" })])?.id).toBe("only");
    expect(lastVisibleMessage(messages.slice(2))).toBeUndefined();
  });

  it("skips the empty assistant row that holds a group's tool step", () => {
    const messages = [
      msg({ id: "a1", role: "assistant", text: "定好了", createdAt: 1 }),
      msg({ id: "step", role: "assistant", text: "", createdAt: 2 }),
    ];
    expect(lastVisibleMessage(messages)?.text).toBe("定好了");
  });
});
