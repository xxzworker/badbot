import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Body of the last `@media (max-width: 768px)` block, where classic's phone rules live. */
function phoneBlock(css: string): string {
  const start = css.lastIndexOf("@media (max-width: 768px)");
  expect(start).toBeGreaterThan(-1);
  return css.slice(start);
}

/** Declarations of one rule, by exact selector text. */
function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf("}", at));
}

const C = ':root[data-ui-style="classic"]';

describe("classic phone 连接应用 button", () => {
  it("is hidden while the chat page has closed the list", () => {
    const phone = phoneBlock(read("./classic-sidebar.css"));
    expect(rule(phone, `${C} .sidebar.is-mobile-closed .rail-connect-btn`)).toContain("visibility: hidden");
    // It must come after the phone rule that forces the button visible, or that rule wins.
    expect(phone.indexOf(".sidebar.is-mobile-closed .rail-connect-btn")).toBeGreaterThan(
      phone.indexOf(`${C} .rail-connect-btn {`),
    );
  });
});
