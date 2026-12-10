// @vitest-environment jsdom
import React, { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessage } from "../types.js";
import type { ReactionEmoji } from "@pibot/protocol";

vi.mock("../utils/markdown.js", () => ({
  renderMarkdown: (text: string) => `<p>${text}</p>`,
  subscribeMarkdownFeatures: () => () => undefined,
}));

import { MessageBubble } from "./MessageBubble.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: ChatMessage = {
  id: "msg-react",
  botId: "bot-1",
  role: "assistant",
  text: "早呀",
  createdAt: 1700000000000,
};

/** Stands in for the server's message.reactions broadcast: apply, re-render, read the screen. */
const Harness: React.FC = () => {
  const [message, setMessage] = useState<ChatMessage>(base);
  return (
    <MessageBubble
      message={message}
      tools={[]}
      isStreaming={false}
      onOpenLightbox={() => undefined}
      onReact={(messageId: string, emoji: ReactionEmoji) => {
        setMessage((current) => ({
          ...current,
          id: messageId,
          reactions: [{ emoji, count: 1, mine: true }],
        }));
      }}
    />
  );
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function click(selector: string): void {
  const el = container.querySelector<HTMLElement>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  act(() => el.click());
}

describe("MessageBubble reactions", () => {
  it("turns a menu emoji into a reaction chip under the reply", () => {
    act(() => root.render(<Harness />));
    expect(container.querySelector(".reaction-chip")).toBeNull();

    click(".bubble-menu-trigger");
    const menuEmoji = [...document.querySelectorAll<HTMLElement>(".bubble-context-reaction")].find(
      (button) => button.textContent === "👍",
    );
    if (menuEmoji === undefined) throw new Error("no 👍 in the menu");
    act(() => menuEmoji.click());

    const chip = container.querySelector(".reaction-chip");
    expect(chip).not.toBeNull();
    expect(chip?.className).toContain("is-mine");
    expect(chip?.textContent).toContain("👍");
    // The menu closes on pick, and the chip carries no second picker under a reply.
    expect(document.querySelector(".bubble-context-menu")).toBeNull();
    expect(container.querySelector(".reaction-add")).toBeNull();
  });
});
