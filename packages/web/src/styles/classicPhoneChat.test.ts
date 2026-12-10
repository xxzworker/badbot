import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Start of the `@media (max-width: 768px)` block that sets classic's phone chat rhythm. */
function phoneStart(css: string): number {
  const start = css.lastIndexOf("@media (max-width: 768px)", css.indexOf("--rhythm-tight: 4px"));
  expect(start).toBeGreaterThan(-1);
  return start;
}

/** Body of that block, where classic's phone chat rules live. */
function phoneBlock(css: string): string {
  return css.slice(phoneStart(css));
}

/** Declarations of one rule, by exact selector text. */
function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf("}", at));
}

const workbench = read("./classic-workbench.css");
const C = ':root[data-ui-style="classic"]';

describe("classic phone chat rhythm", () => {
  const phone = phoneBlock(workbench);

  it("has three steps: tight inside a kind, kind between kinds, turn between turns", () => {
    const tokens = rule(phone, `${C} .chat-main`);
    expect(tokens).toContain("--rhythm-tight: 4px");
    expect(tokens).toContain("--rhythm-kind: 12px");
    expect(tokens).toContain("--rhythm-turn: 24px");
  });

  it("keeps the phone-only part: the 44px working line", () => {
    expect(rule(phone, `${C} .messages-stream > .activity-slot.is-busy`)).toContain("height: 44px");
  });
});

const px = (block: string, name: string): number => {
  const value = new RegExp(`${name}: (\\d+)px`).exec(block)?.[1];
  expect(value, name).toBeDefined();
  return Number(value);
};

describe("classic chat rhythm on every width", () => {
  const desktop = workbench.slice(0, phoneStart(workbench));
  const wide = rule(desktop, `${C} .chat-main`);

  it("has three steps outside any media query, tight < kind < turn", () => {
    const [tight, kind, turn] = ["--rhythm-tight", "--rhythm-kind", "--rhythm-turn"].map((name) => px(wide, name));
    expect(tight).toBeLessThan(kind!);
    expect(kind).toBeLessThan(turn!);
  });

  it("is a size up from the phone on each step", () => {
    const narrow = rule(phoneBlock(workbench), `${C} .chat-main`);
    for (const name of ["--rhythm-tight", "--rhythm-kind", "--rhythm-turn"]) {
      expect(px(wide, name), name).toBeGreaterThan(px(narrow, name));
    }
  });

  it("docks the job cards a tight step apart and the composer a kind step below them", () => {
    expect(rule(workbench, `${C} .chat-docked`)).toContain("gap: var(--rhythm-kind)");
    expect(rule(workbench, `${C} .job-bar`)).toContain("gap: var(--rhythm-tight)");
  });

  it("spaces each boundary with its step", () => {
    expect(rule(desktop, `${C} .messages-stream`)).toContain("gap: var(--rhythm-tight)");
    expect(rule(desktop, `${C} .messages-stream > .message-row`)).toContain("margin-block: 0");
    expect(desktop).toMatch(/\.message-row\.is-user \+ \.message-row:not\(\.is-user\)[^{]*\{[^}]*var\(--rhythm-turn\)/);
    expect(rule(desktop, `${C} .messages-stream > .turn-closing-row`)).toContain("var(--rhythm-kind)");
    expect(rule(desktop, `${C} .messages-stream > :is(.message-row, .approval-card, .ask-card) + .activity-slot`)).toContain(
      "var(--rhythm-kind)",
    );
  });

  it("needs no !important: chat.css no longer pins classic rows", () => {
    const chat = read("./chat.css");
    expect(chat).not.toMatch(/\[data-ui-style="classic"\] \.message-row[^{]*\{[^}]*margin[^}]*!important/);
    const rhythm = desktop.slice(desktop.indexOf(`${C} .chat-main {`));
    expect(rhythm.slice(0, rhythm.indexOf("@media"))).not.toContain("!important");
  });
});
