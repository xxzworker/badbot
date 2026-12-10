import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotThread } from "../utils/botThread.js";
import { BotThreadRow } from "./BotThreadRow.js";
import { BotThreadModal } from "./BotThreadModal.js";

const thread: BotThread = {
  id: "thread:代码工人 Bot:in1",
  peerKey: "代码工人 Bot",
  peerName: "代码工人 Bot",
  peerBotId: "bot-coder",
  items: [
    { id: "in1", speaker: "peer", text: "请检查构建脚本", createdAt: 1 },
    { id: "a2", speaker: "self", text: "检查完了，没问题", createdAt: 2 },
  ],
};

describe("BotThreadRow", () => {
  it("renders a collapsed count line with the peer name", () => {
    const markup = renderToStaticMarkup(
      <BotThreadRow thread={thread} onOpen={() => undefined} />,
    );
    expect(markup).toContain("2 条消息往来：");
    expect(markup).toContain("代码工人 Bot");
    expect(markup).not.toContain("请检查构建脚本");
  });

  it("shows a pending mark when the peer is still answering", () => {
    const markup = renderToStaticMarkup(
      <BotThreadRow thread={{ ...thread, pending: true }} onOpen={() => undefined} />,
    );
    expect(markup).toContain("正在回复");
  });
});

describe("BotThreadModal", () => {
  it("renders both sides and a close button", () => {
    const markup = renderToStaticMarkup(
      <BotThreadModal
        open
        thread={thread}
        selfBot={{ id: "bot-self", name: "管家 Bot", state: "idle", activeJobs: 0 }}
        peerBot={{ id: "bot-coder", name: "代码工人 Bot", state: "idle", activeJobs: 0 }}
        onClose={() => undefined}
        onOpenLightbox={() => undefined}
      />,
    );
    expect(markup).toContain("管家 Bot");
    expect(markup).toContain("代码工人 Bot");
    expect(markup).toContain("请检查构建脚本");
    expect(markup).toContain("检查完了，没问题");
    expect(markup).toContain("关闭聊天");
  });

  it("renders image attachments inside the thread bubbles", () => {
    const markup = renderToStaticMarkup(
      <BotThreadModal
        open
        thread={{
          ...thread,
          items: [
            {
              id: "in1",
              speaker: "peer",
              text: "看图",
              attachments: [
                {
                  kind: "image",
                  url: "/api/v1/media/cat.png",
                  name: "猫.png",
                  mimeType: "image/png",
                },
              ],
              createdAt: 1,
            },
          ],
        }}
        selfBot={{ id: "bot-self", name: "管家 Bot", state: "idle", activeJobs: 0 }}
        peerBot={{ id: "bot-coder", name: "代码工人 Bot", state: "idle", activeJobs: 0 }}
        onClose={() => undefined}
        onOpenLightbox={() => undefined}
      />,
    );
    expect(markup).toContain("/api/v1/media/cat.png");
    expect(markup).toContain("猫.png");
  });
});
