import React from "react";
import { describe, expect, it, vi } from "vitest";
import type { ToolCallView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";

vi.mock("../utils/markdown.js", () => ({
  renderMarkdown: (text: string) => `<p>${text}</p>`,
}));

import { renderToStaticMarkup } from "react-dom/server";
import { MessageBubble, hasMyReaction, senderBotOf, settingsLinkPath } from "./MessageBubble.js";

function render(message: ChatMessage, isStreaming = false): string {
  return renderToStaticMarkup(
    <MessageBubble
      message={message}
      tools={[]}
      isStreaming={isStreaming}
      onOpenLightbox={() => undefined}
    />
  );
}

function count(markup: string, value: string): number {
  return markup.split(value).length - 1;
}

function assistantMessage(text: string): ChatMessage {
  return {
    id: "msg-1",
    botId: "bot-1",
    role: "assistant",
    text,
    createdAt: 1700000000000,
  };
}

describe("MessageBubble", () => {
  function imageAttachments(count: number): NonNullable<ChatMessage["attachments"]> {
    return Array.from({ length: count }, (_, index) => ({
      kind: "image" as const,
      url: `/media/generated-${index + 1}.png`,
      name: `generated-${index + 1}.png`,
    }));
  }

  function imageTool(id: string, messageId: string): ToolCallView {
    return {
      id,
      botId: "bot-1",
      messageId,
      name: "generate_image",
      class: "card",
      summary: "生图：人物三视图",
      status: "ok",
      startedAt: 1,
    };
  }

  it.each([1, 2, 4])("renders %s generated images in one card", (count) => {
    const message = { ...assistantMessage(""), attachments: imageAttachments(count) };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[imageTool("image-1", message.id)]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
      />,
    );
    expect((markup.match(/<img /g) ?? []).length).toBe(count);
    expect(markup).toContain(count > 1 ? "tool-image-card-grid" : "tool-image-card-img");
    expect(markup).toContain("人物三视图");
    expect((markup.match(/人物三视图/g) ?? []).length).toBe(1);
    if (count > 1) expect(markup).not.toContain("message-attachments");
  });

  it("gives each image call its own pictures when the pictures name their call", () => {
    const pictures = imageAttachments(3).map((image, index) => ({
      ...image,
      generated: { toolCallId: index === 0 ? "front" : "back", prompt: "人物三视图" },
    }));
    const message = { ...assistantMessage(""), attachments: pictures };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[imageTool("front", message.id), imageTool("back", message.id)]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
      />,
    );
    const cards = markup.split('class="tool-image-card"').slice(1);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain("generated-1.png");
    expect(cards[0]).not.toContain("generated-2.png");
    expect(cards[1]).toContain("generated-2.png");
    expect(cards[1]).toContain("generated-3.png");
    expect(markup).not.toContain("message-attachments");
  });

  it("puts older pictures, which do not name their call, in the first successful image card", () => {
    const message = { ...assistantMessage(""), attachments: imageAttachments(2) };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[imageTool("image-1", message.id), imageTool("image-2", message.id)]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
      />,
    );
    expect((markup.match(/<img /g) ?? []).length).toBe(2);
    expect((markup.match(/class="tool-image-card"/g) ?? []).length).toBe(1);
    expect(markup).not.toContain("message-attachments");
  });

  it("shows the owner's reaction as a chip under the reply, so a menu emoji has a visible result", () => {
    const message: ChatMessage = {
      ...assistantMessage("早呀"),
      reactions: [{ emoji: "👍", count: 1, mine: true }],
    };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        onReact={() => undefined}
      />
    );
    expect(markup).toContain('class="reaction-chip is-mine"');
    expect(markup).not.toContain("添加表情回应");
  });

  it("keeps the reaction row empty until a reaction exists", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage("早呀")}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        onReact={() => undefined}
      />
    );
    expect(markup).not.toContain("reaction-chip");
    expect(markup).not.toContain("添加表情回应");
  });

  it("keeps the owner's own emoji marked as pressed in the message menu", () => {
    const reactions = [
      { emoji: "👍" as const, count: 1, mine: true },
      { emoji: "❤️" as const, count: 2, mine: false },
    ];
    expect(hasMyReaction(reactions, "👍")).toBe(true);
    expect(hasMyReaction(reactions, "❤️")).toBe(false);
    expect(hasMyReaction(undefined, "👍")).toBe(false);
  });

  it("hides the reaction row when the view cannot send them", () => {
    const message: ChatMessage = {
      ...assistantMessage("早呀"),
      reactions: [{ emoji: "👍", count: 1, mine: true }],
    };
    expect(render(message)).not.toContain("reaction-chip");
  });

  it("renders one bubble per paragraph, in order, with a single meta row", () => {
    const markup = render(assistantMessage("第一段\n\n第二段\n\n第三段"));
    expect(count(markup, 'class="assistant-bubble"')).toBe(3);
    expect(markup.indexOf("第一段")).toBeLessThan(markup.indexOf("第二段"));
    expect(markup.indexOf("第二段")).toBeLessThan(markup.indexOf("第三段"));
    expect(count(markup, 'class="assistant-message-meta"')).toBe(1);
  });

  it("keeps a single paragraph as a single bubble", () => {
    const markup = render(assistantMessage("只有一句话"));
    expect(count(markup, 'class="assistant-bubble"')).toBe(1);
  });

  it("shows a typing bubble while streaming without text", () => {
    const markup = render(assistantMessage(""), true);
    expect(count(markup, 'class="assistant-bubble typing-bubble"')).toBe(1);
    expect(markup).toContain('aria-label="对方正在输入"');
    expect(count(markup, 'class="typing-dot"')).toBe(3);
    expect(markup).not.toContain("streaming-cursor");
  });

  it("keeps typing dots in bot mode while hidden thinking is streaming", () => {
    const message: ChatMessage = { ...assistantMessage(""), thinking: "先想一下" };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[]}
        isStreaming
        displayMode="bot"
        onOpenLightbox={() => undefined}
      />,
    );
    expect(markup).toContain("typing-bubble");
    expect(markup).not.toContain("先想一下");
  });

  it("shows thinking text while thinking in debug, without a second typing bubble", () => {
    // The preview only shows a line long enough to be worth reading, so this one is a sentence.
    const thinking = "先想一下这个搜索接口怎么抓";
    const message: ChatMessage = { ...assistantMessage(""), thinking };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[]}
        isStreaming
        displayMode="debug"
        onOpenLightbox={() => undefined}
      />,
    );
    expect(markup).not.toContain("typing-bubble");
    expect(markup).toContain("正在思考…");
    expect(markup).toContain(thinking);
  });

  it("renders nothing between turns when idle without text", () => {
    const markup = render(assistantMessage(""), false);
    expect(markup).not.toContain("assistant-bubble");
    expect(markup).not.toContain("对方正在输入");
  });

  it("separates a failed turn from a stop in the quiet system rows", () => {
    const failed = render({ ...assistantMessage("出错了：图片服务未配置"), role: "system" });
    expect(failed).toContain("turn-closing-row is-error");
    expect(failed).toContain("出错了：图片服务未配置");
    // the danger row keeps its mark, so the colour is not the only signal
    expect(failed).toContain("turn-closing-icon");

    const stopped = render({ ...assistantMessage("已停止"), role: "system" });
    expect(stopped).toContain("turn-closing-row is-stopped");
    expect(stopped).not.toContain("is-error");

    const plain = render({ ...assistantMessage("上下文已压缩，保留最近 20 条消息"), role: "system" });
    expect(plain).not.toContain("turn-closing-row");
  });

  it("renders a video player, an audio player and a download card for bot attachments", () => {
    const markup = render({
      ...assistantMessage("做好了"),
      attachments: [
        { kind: "video", url: "/api/v1/media/a.mp4", name: "演示.mp4" },
        { kind: "audio", url: "/api/v1/media/b.mp3", name: "旁白.mp3" },
        { kind: "file", url: "/api/v1/media/c.pdf", name: "报告.pdf", size: 1536 },
      ],
    });
    expect(markup).toContain('<video class="message-attachment-video" src="/api/v1/media/a.mp4"');
    expect(markup).toContain('<audio class="message-attachment-audio" src="/api/v1/media/b.mp3"');
    expect(markup).toContain('href="/api/v1/media/c.pdf" download="报告.pdf"');
    expect(markup).toContain("1.5 KB");
    expect(markup).not.toContain("<img");
  });

  it("names the sender of a history bot message from the fromBotId the server stamps", () => {
    const message: ChatMessage = {
      id: "msg-2",
      botId: "bot-1",
      role: "user",
      text: "[来自 worker 的消息]\n主人让我转告你：他现在要去上班了。",
      origin: "bot",
      fromBotId: "bot-worker",
      createdAt: 1700000000000,
    };
    const worker = { id: "bot-worker", name: "worker", state: "idle" as const, activeJobs: 0 };
    expect(senderBotOf(message, [worker])).toBe(worker);
    const { fromBotId: _stamped, ...unstamped } = message;
    expect(senderBotOf(unstamped, [worker])).toBeUndefined();

    const markup = render(message);
    expect(markup).toContain("bot-cross-row");
    expect(markup).not.toContain("[来自 worker 的消息]");
    expect(markup).toContain("主人让我转告你");
  });

  it("reads an ask-out as our own question to the other assistant, not as their reply", () => {
    const message: ChatMessage = {
      id: "ask-out:a1",
      botId: "bot-1",
      role: "assistant",
      text: "请检查构建脚本",
      origin: "bot",
      fromBotId: "bot-worker",
      createdAt: 1700000000000,
    };
    const worker = { id: "bot-worker", name: "worker", state: "idle" as const, activeJobs: 0, avatar: "🐙" };
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={[]}
        isStreaming={false}
        botAvatar="🦉"
        senderBot={worker}
        displayMode="debug"
        onOpenLightbox={() => undefined}
      />,
    );
    expect(markup).toContain("bot-cross-row is-ask-out");
    expect(markup).toContain("问 worker");
    expect(markup).not.toContain("worker 回复");
    // Our avatar, not the peer's.
    expect(markup).toContain("🦉");
    expect(markup).not.toContain("🐙");
  });

  it("renders user message delivery tags between time and message-actions", () => {
    const userMsg = (delivery?: "queued" | "sending" | "delivered" | "failed"): ChatMessage => {
      const msg: ChatMessage = {
        id: "msg-u-1",
        botId: "bot-1",
        role: "user",
        text: "测试消息",
        createdAt: 1700000000000,
      };
      if (delivery !== undefined) {
        msg.delivery = delivery;
      }
      return msg;
    };

    // 1. Queued
    const queuedMarkup = render(userMsg("queued"));
    expect(queuedMarkup).toContain('class="delivery-tag is-queued"');
    expect(queuedMarkup).toContain("排队中");
    expect(queuedMarkup.indexOf("message-time")).toBeLessThan(queuedMarkup.indexOf("delivery-tag"));
    expect(queuedMarkup.indexOf("delivery-tag")).toBeLessThan(queuedMarkup.indexOf("message-actions"));

    // 2. Sending
    const sendingMarkup = render(userMsg("sending"));
    expect(sendingMarkup).toContain('class="delivery-tag is-sending"');
    expect(sendingMarkup).toContain("发送中…");
    expect(sendingMarkup.indexOf("message-time")).toBeLessThan(sendingMarkup.indexOf("delivery-tag"));
    expect(sendingMarkup.indexOf("delivery-tag")).toBeLessThan(sendingMarkup.indexOf("message-actions"));

    // 3. HTTP/WS ack is not a read receipt
    const deliveredMarkup = render(userMsg("delivered"));
    expect(deliveredMarkup).not.toContain("已读");
    expect(deliveredMarkup).not.toContain("已收到");
    expect(deliveredMarkup).not.toContain("delivery-tag");
    // Delivered is the normal case: no standing ✓✓ under every own message.
    expect(deliveredMarkup).not.toContain("已送达");
    expect(deliveredMarkup).not.toContain("✓✓");

    // 4. Failed with retry button
    const failedMarkup = render(userMsg("failed"));
    expect(failedMarkup).toContain('class="delivery-tag is-failed"');
    expect(failedMarkup).toContain("发送失败 · ");
    expect(failedMarkup).toContain("重试");
    expect(failedMarkup.indexOf("message-time")).toBeLessThan(failedMarkup.indexOf("delivery-tag"));
    expect(failedMarkup.indexOf("delivery-tag")).toBeLessThan(failedMarkup.indexOf("message-actions"));

    const receivedMarkup = renderToStaticMarkup(
      <MessageBubble
        message={userMsg("delivered")}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        receipt="received"
      />,
    );
    expect(receivedMarkup).toContain('class="delivery-tag is-received"');
    expect(receivedMarkup).toContain("已收到");
    expect(receivedMarkup).not.toContain("已读");

    // 5. Consecutive queued user messages: the first hides its meta row so only one 排队中 row renders.
    const hiddenQueuedMarkup = renderToStaticMarkup(
      <MessageBubble
        message={userMsg("queued")}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        group="first"
        hideMeta={true}
      />,
    );
    const lastQueuedMarkup = renderToStaticMarkup(
      <MessageBubble
        message={userMsg("queued")}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        group="last"
        hideMeta={false}
      />,
    );
    const combined = hiddenQueuedMarkup + lastQueuedMarkup;
    expect(combined.match(/class="user-message-meta"/g)).toHaveLength(1);
    expect(combined.match(/class="delivery-tag is-queued"/g)).toHaveLength(1);

    // 6. Failed and sending messages keep their meta row even when hideMeta is true.
    const failedHiddenMarkup = renderToStaticMarkup(
      <MessageBubble
        message={userMsg("failed")}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        group="first"
        hideMeta={true}
      />,
    );
    expect(failedHiddenMarkup).toContain('class="delivery-tag is-failed"');
    expect(failedHiddenMarkup).toContain("重试");

    // 7. Queued with activity label shows "排队中 · 正在运行 bash".
    const queuedWithActivityMarkup = renderToStaticMarkup(
      <MessageBubble
        message={userMsg("queued")}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
        queuedActivityLabel="正在运行 bash"
      />,
    );
    expect(queuedWithActivityMarkup).toContain('class="delivery-tag is-queued"');
    expect(queuedWithActivityMarkup).toContain("排队中 · 正在运行 bash");
  });

  it("collapses thinking and hides the typing bubble once a tool is running", () => {
    const message: ChatMessage = { ...assistantMessage(""), thinking: "先列一下目录看清楚再动手" };
    const tools = [
      {
        id: "t1",
        botId: "bot-1",
        messageId: "msg-1",
        name: "bash",
        status: "running" as const,
        startedAt: 1,
        class: "activity" as const,
        summary: "ls",
      },
    ];
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={tools}
        isStreaming
        displayMode="debug"
        onOpenLightbox={() => undefined}
      />,
    );
    expect(markup).toContain("思考");
    expect(markup).not.toContain("正在思考…");
    // Collapsed, but the newest line stays on the header as a live preview.
    expect(markup).toContain("process-header-preview");
    expect(markup).not.toContain("typing-bubble");
  });

  it("keeps reasoning collapsed by default in debug mode and shows it only in debug mode", () => {
    const message: ChatMessage = {
      id: "msg-think-1",
      botId: "bot-guanjia",
      role: "assistant",
      text: "好的",
      thinking: "先看看需求",
      createdAt: 1700000000000,
    };
    const debugMarkup = renderToStaticMarkup(
      <MessageBubble message={message} tools={[]} isStreaming={false} displayMode="debug" onOpenLightbox={() => undefined} />
    );
    expect(debugMarkup).toContain("思考");
    expect(debugMarkup).not.toContain("process-timeline-list");

    const botMarkup = renderToStaticMarkup(
      <MessageBubble message={message} tools={[]} isStreaming={false} displayMode="bot" onOpenLightbox={() => undefined} />
    );
    expect(botMarkup).not.toContain("先看看需求");
  });

  it("renders structured debug header and tool execution steps in debug mode", () => {
    const message: ChatMessage = {
      id: "msg-debug-1",
      botId: "bot-guanjia",
      role: "assistant",
      text: "正在为您执行任务",
      createdAt: 1700000000000,
    };
    const tools = [
      {
        id: "t1",
        botId: "bot-guanjia",
        messageId: "msg-debug-1",
        name: "bash",
        class: "activity" as const,
        summary: "bash: pnpm test",
        status: "ok" as const,
        output: "All 25 tests passed",
        startedAt: 1000,
        endedAt: 1500,
      },
    ];

    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={tools}
        isStreaming={false}
        botName="管家 Bot"
        displayMode="debug"
        showSenderHeader
        defaultExpandTools
        onOpenLightbox={() => undefined}
      />
    );

    expect(markup).toContain("assistant-sender-header is-debug");
    expect(markup).toContain("管家 Bot");
    expect(markup).toContain("assistant-debug-pill");
    expect(markup).toContain("调试");
    // The step is the command itself; "终端 · 运行命令" in front of it said the same thing twice.
    expect(markup).toContain("$ pnpm test");
    expect(markup).not.toContain("终端");
    expect(markup).not.toContain("运行命令");
    expect(markup).not.toContain("All 25 tests passed");
  });

  it("expands tool steps by default in debug mode so tool targets are visible and follow the text that called them", () => {
    const message: ChatMessage = {
      id: "msg-debug-3",
      botId: "bot-guanjia",
      role: "assistant",
      text: "好的",
      createdAt: 1700000000000,
    };
    const tools = [
      {
        id: "t3",
        botId: "bot-guanjia",
        messageId: "msg-debug-3",
        name: "bash",
        class: "activity" as const,
        summary: "bash: pnpm test",
        status: "ok" as const,
        output: "All 25 tests passed",
        startedAt: 1000,
        endedAt: 1500,
      },
    ];

    const markup = renderToStaticMarkup(
      <MessageBubble message={message} tools={tools} isStreaming={false} displayMode="debug" onOpenLightbox={() => undefined} />
    );

    // A single tool renders as one row: no group header, the tool itself is the header.
    expect(markup).toContain("pnpm test");
    expect(markup).not.toContain("All 25 tests passed");
    // A message's text is written before the tool calls it makes, so its steps follow the text.
    expect(markup.indexOf("好的")).toBeLessThan(markup.indexOf("pnpm test"));
  });

  it("lists every tool as its own row in debug mode, with no group header to open first", () => {
    const message: ChatMessage = {
      id: "msg-debug-4",
      botId: "bot-guanjia",
      role: "assistant",
      text: "好的",
      createdAt: 1700000000000,
    };
    const tools = [
      {
        id: "t4",
        botId: "bot-guanjia",
        messageId: "msg-debug-4",
        name: "bash",
        class: "activity" as const,
        summary: "bash: pnpm test",
        status: "ok" as const,
        output: "All 25 tests passed",
        startedAt: 1000,
        endedAt: 1500,
      },
      {
        id: "t4b",
        botId: "bot-guanjia",
        messageId: "msg-debug-4",
        name: "read",
        class: "activity" as const,
        summary: "read: README.md",
        status: "ok" as const,
        startedAt: 1600,
        endedAt: 1700,
      },
    ];

    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={tools}
        isStreaming={false}
        displayMode="debug"
        defaultExpandTools={false}
        onOpenLightbox={() => undefined}
      />
    );

    expect(markup).not.toContain("process-header-chips");
    expect(markup).toContain("$ pnpm test");
    expect(markup).toContain("read README.md");
  });

  it("renders debug header and tools even when assistant message text is empty (tool-only turn)", () => {
    const message: ChatMessage = {
      id: "msg-debug-2",
      botId: "bot-guanjia",
      role: "assistant",
      text: "",
      createdAt: 1700000000000,
    };
    const tools = [
      {
        id: "t2",
        botId: "bot-guanjia",
        messageId: "msg-debug-2",
        name: "read",
        class: "activity" as const,
        summary: "read: package.json",
        status: "ok" as const,
        output: '{"name": "pibot"}',
        startedAt: 2000,
        endedAt: 2100,
      },
    ];

    const markup = renderToStaticMarkup(
      <MessageBubble
        message={message}
        tools={tools}
        isStreaming={false}
        botName="代码工人 Bot"
        displayMode="debug"
        showSenderHeader
        defaultExpandTools
        onOpenLightbox={() => undefined}
      />
    );

    expect(markup).toContain("代码工人 Bot");
    expect(markup).toContain("调试");
    expect(markup).toContain("read package.json");
    // No bubble text means no meta row: a stray time under every tool row was noise.
    expect(markup).not.toContain("assistant-message-meta");
  });

  it("room layout puts the avatar beside the bubble and the name inside the first bubble", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage("大家好")}
        tools={[]}
        isStreaming={false}
        botName="猫咪工程师"
        botAvatar="mascot:mint"
        showSenderHeader={true}
        layout="room"
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).toContain('class="room-assistant-row"');
    expect(count(markup, 'class="room-sender-avatar"')).toBe(1);
    expect(markup).toContain("mascot-mint");
    expect(markup).toContain('class="room-sender-name is-in-bubble"');
    expect(markup).toContain("猫咪工程师");
    expect(markup).not.toContain("assistant-sender-header");
    expect(markup.indexOf("assistant-bubble")).toBeLessThan(markup.indexOf("room-sender-name"));
    expect(markup.indexOf("room-sender-name")).toBeLessThan(markup.indexOf("大家好"));
  });

  it("room layout shows an attachment-only message as an image", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={{
          ...assistantMessage(""),
          attachments: [
            { kind: "image", url: "/api/v1/media/chart.png", name: "营收图" },
          ],
        }}
        tools={[]}
        isStreaming={false}
        botName="猫咪工程师"
        layout="room"
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).toContain('class="room-assistant-row"');
    expect(markup).toContain('<img src="/api/v1/media/chart.png?thumb" alt="营收图"');
    expect(markup).toContain('class="message-attachments"');
  });

  it("room layout hides the repeated avatar and name but keeps the avatar column", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage("接着说")}
        tools={[]}
        isStreaming={false}
        botName="猫咪工程师"
        botAvatar="mascot:mint"
        showSenderHeader={false}
        hideMeta={true}
        layout="room"
        group="middle"
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).toContain("is-grouped");
    expect(markup).toContain("is-burst-continue");
    expect(markup).toContain('class="room-sender-avatar"');
    expect(markup).not.toContain("bot-mascot");
    expect(markup).not.toContain("room-sender-name");
    expect(markup).not.toContain("assistant-message-meta");
  });

  it("room layout puts the avatar beside the run's last bubble, where the tail is", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage("说完了")}
        tools={[]}
        isStreaming={false}
        botName="猫咪工程师"
        botAvatar="mascot:mint"
        showSenderHeader={false}
        layout="room"
        group="last"
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).toContain("bot-mascot");
    expect(markup).not.toContain("room-sender-name");
  });

  it("dm layout keeps the plain container without a side avatar", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage("你好")}
        tools={[]}
        isStreaming={false}
        botName="助手"
        showSenderHeader={false}
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).not.toContain("room-assistant-row");
    expect(markup).not.toContain("room-sender-avatar");
    expect(markup).not.toContain("is-room");
  });

  it("marks owner messages in a room so their bubble can be black", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={{ id: "u1", botId: "room-1", role: "user", text: "大家看看", createdAt: 1700000000000 }}
        tools={[]}
        isStreaming={false}
        layout="room"
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).toContain("message-row is-user is-room");
    expect(markup).toContain('class="user-bubble"');
    expect(markup).not.toContain("room-sender-avatar");
  });

  it("keeps the structured debug header in a room in debug mode", () => {
    const markup = renderToStaticMarkup(
      <MessageBubble
        message={assistantMessage("调试中")}
        tools={[]}
        isStreaming={false}
        botName="猫咪设计师"
        showSenderHeader={true}
        layout="room"
        displayMode="debug"
        onOpenLightbox={() => undefined}
      />
    );
    expect(markup).toContain("assistant-sender-header");
    expect(markup).not.toContain("room-assistant-row");
  });
});

describe("settingsLinkPath", () => {
  const origin = "https://bot.example.com";

  it("keeps same-origin settings links in the app", () => {
    expect(settingsLinkPath("/settings/general", origin)).toBe("/settings/general");
    expect(settingsLinkPath(`${origin}/settings/models#key`, origin)).toBe("/settings/models#key");
  });

  it("leaves other links to the browser", () => {
    expect(settingsLinkPath("https://example.org/settings/general", origin)).toBeNull();
    expect(settingsLinkPath("/api/files/a.png", origin)).toBeNull();
    expect(settingsLinkPath("/settings", origin)).toBeNull();
    expect(settingsLinkPath("http://[bad", origin)).toBeNull();
  });
});
