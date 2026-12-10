import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageReaction } from "@pibot/protocol";
import { MessageReactions } from "./MessageReactions.js";

function render(reactions: MessageReaction[] | undefined): string {
  return renderToStaticMarkup(
    <MessageReactions messageId="m1" reactions={reactions} onReact={() => undefined} />
  );
}

describe("MessageReactions", () => {
  it("renders one chip per emoji with its count, marking the owner's own", () => {
    const markup = render([
      { emoji: "👍", count: 2, mine: true },
      { emoji: "❤️", count: 1, mine: false },
    ]);
    expect(markup).toContain('class="reaction-chip is-mine"');
    expect(markup).toContain("👍");
    expect(markup).toContain(">2<");
    expect(markup).toContain("❤️");
    expect(markup).toContain('aria-label="添加表情回应"');
  });

  it("shows only the add button when nothing was reacted", () => {
    const markup = render(undefined);
    expect(markup).not.toContain("reaction-chip");
    expect(markup).toContain("添加表情回应");
  });

  it("shows a bot's chip without the picker under the owner's own message", () => {
    const markup = renderToStaticMarkup(
      <MessageReactions
        messageId="m1"
        reactions={[{ emoji: "👍", count: 1, mine: false }]}
        onReact={() => undefined}
        picker={false}
      />
    );
    expect(markup).toContain('class="reaction-chip"');
    expect(markup).not.toContain("添加表情回应");
  });

  it("drops emoji outside the fixed set", () => {
    expect(render([{ emoji: "🍕", count: 1, mine: true }])).not.toContain("🍕");
  });
});
