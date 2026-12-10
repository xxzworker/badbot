import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A code block in a bot reply must read as a code box in both styles: monospace text on its own
// background inside a border, a header with the language and copy button, and long lines that
// scroll inside the box instead of widening the bubble. These pin the rules that make that true.

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const markdownCss = read("./markdown.css");
const chatCss = read("./chat.css");
const classicCss = read("./classic-workbench.css");

/** Every declaration block whose selector list contains `selector` exactly, @media unwrapped. */
function declarations(source: string, selector: string): string {
  const out: string[] = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.trim());
    if (selectors.includes(selector)) out.push(match[2] ?? "");
  }
  return out.join(";");
}

describe("code block in a bot reply", () => {
  it("is a bordered box with its own background", () => {
    const box = declarations(markdownCss, ".code-block");
    expect(box).toContain("border: 1px solid var(--line)");
    expect(box).toContain("background-color: var(--surface)");
    expect(box).toContain("overflow: hidden");
  });

  it("sets the code in the monospace stack", () => {
    expect(declarations(markdownCss, ".code-block code")).toContain("font-family: var(--font-mono)");
    expect(declarations(chatCss, ".markdown-body pre code")).toContain("font-family: var(--font-mono)");
  });

  it("scrolls a long line inside the box", () => {
    expect(declarations(markdownCss, ".code-block pre")).toContain("overflow-x: auto");
    expect(declarations(chatCss, ".markdown-body pre")).toContain("overflow-x: auto");
  });

  it("has a header row with the language on one side and the actions on the other", () => {
    const header = declarations(markdownCss, ".code-block-header");
    expect(header).toContain("display: flex");
    expect(header).toContain("justify-content: space-between");
    expect(header).toContain("border-bottom: 1px solid var(--line)");
  });

  it("keeps inline code a small chip, distinct from the block", () => {
    const inline = declarations(chatCss, ".markdown-body code");
    expect(inline).toContain("font-family: var(--font-mono)");
    expect(inline).toContain("background-color: var(--surface-sunken)");
    expect(inline).toContain("border: 1px solid var(--line)");
    // Inside a block the chip chrome is dropped, so block code is not a row of chips.
    const blockCode = declarations(markdownCss, ".code-block code");
    expect(blockCode).toContain("background: transparent");
    expect(blockCode).toContain("border: none");
  });

  it("modern keeps a tinted box with an accent edge, in the bubble's own ink", () => {
    const modern = declarations(
      chatCss,
      ':root:not([data-ui-style="classic"]) .user-bubble .code-block',
    );
    expect(modern).toContain("border-left: 3px solid var(--bubble-code-edge)");
    expect(modern).toMatch(/background-color: color-mix\(in srgb, var\(--bubble-code-edge\) \d+%, transparent\)/);
    expect(declarations(chatCss, ':root:not([data-ui-style="classic"]) .assistant-bubble')).toContain(
      "--bubble-code-edge: var(--accent)",
    );
    expect(declarations(chatCss, ':root:not([data-ui-style="classic"]) .user-bubble')).toContain(
      "--bubble-code-edge: var(--user-bubble-time)",
    );
  });

  it("a sent bubble's inline-code chip stays out of its fenced blocks", () => {
    // `.user-bubble code` outranked `.code-block code` and drew a chip behind every line of a block.
    for (const match of chatCss.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
      for (const selector of (match[1] ?? "").split(",").map((part) => part.trim())) {
        expect(selector, selector).not.toMatch(/\.user-bubble(?: \.markdown-body)? code$/);
      }
    }
  });

  it("classic never takes the border, background or monospace away", () => {
    for (const selector of [
      ':root[data-ui-style="classic"] .assistant-bubble .code-block',
      ':root[data-ui-style="classic"] .code-block pre',
      ':root[data-ui-style="classic"] .code-block-header',
    ]) {
      const rules = declarations(classicCss, selector);
      expect(rules, selector).not.toMatch(/border:\s*(?:none|0)/);
      expect(rules, selector).not.toMatch(/font-family:(?!\s*var\(--font-(?:mono|sans)\))/);
    }
    expect(declarations(classicCss, ':root[data-ui-style="classic"] .assistant-bubble .code-block')).not.toContain(
      "background",
    );
  });
});
