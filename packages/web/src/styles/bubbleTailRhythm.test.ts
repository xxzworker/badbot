import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const chatCss = readFileSync(new URL("./chat.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every declaration block whose selector list contains `selector` exactly, @media unwrapped. */
function declarations(source: string, selector: string): string {
  const out: string[] = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.trim());
    if (selectors.includes(selector)) out.push(match[2] ?? "");
  }
  return out.join(";");
}

describe("modern bubble spacing and tail alignment", () => {
  it("drops the 1px border on modern assistant bubbles and aligns the tail to bottom: 0", () => {
    const bubble = declarations(chatCss, ':root:not([data-ui-style="classic"]) .assistant-bubble');
    expect(bubble).toContain("border: none");

    const assistantTail = declarations(
      chatCss,
      ':root:not([data-ui-style="classic"]) .message-row:not(.is-user) .assistant-bubble::after',
    );
    expect(assistantTail).toContain("bottom: 0");
    expect(assistantTail).not.toContain("bottom: -1px");
  });

  it("does not stack .is-burst-continue negative margins onto the grouped row rhythm", () => {
    expect(chatCss).not.toContain(".is-burst-continue");
    expect(chatCss).toContain(
      ':root:not([data-ui-style="classic"]) .messages-stream:not(.is-debug) .message-row:is(.is-group-first, .is-group-middle)',
    );
  });

  it("lays out bubble hover actions horizontally so short bubbles never overlap the bubble above", () => {
    const hoverActions = declarations(chatCss, ".bubble-hover-actions");
    expect(hoverActions).toContain("flex-direction: row");
    expect(hoverActions).not.toContain("flex-direction: column");

    const userHoverActions = declarations(chatCss, ".user-bubble > .bubble-hover-actions");
    expect(userHoverActions).toContain("flex-direction: row-reverse");

    const assistantBubble = declarations(chatCss, ':root:not([data-ui-style="classic"]) .assistant-bubble');
    expect(assistantBubble).toContain("max-width: calc(100% - 64px)");
  });
});
