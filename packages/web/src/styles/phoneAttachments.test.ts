import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./chat.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Declarations of the first rule with this exact selector text at or after `from`. */
function rule(selector: string, from = 0): string {
  const at = css.indexOf(`${selector} {`, from);
  expect(at, selector).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf("}", at));
}

const phone = css.indexOf("@media (max-width: 768px)");

describe("pictures in a phone chat", () => {
  it("shows a single tall picture whole, with its box held before it loads", () => {
    const img = rule("  .message-attachments .message-attachment-thumb img", phone);
    expect(img).toContain("height: auto;");
    expect(img).toContain("max-width: 100%;");
    expect(img).toContain("min-height: calc(var(--phone-thumb-w) * 0.75);");
    expect(img).toContain("max-height: min(420px, 62vh);");
    expect(img).toContain("object-fit: contain;");
    expect(img).not.toContain("cover");
    expect(img).not.toContain("object-position");
  });

  it("fits a tall picture whole on the stack's front card instead of cutting it", () => {
    // The phone rule comes after the shared one, so it wins on a phone only.
    const shared = css.indexOf(".message-attachments-stack-card img {");
    expect(rule(".message-attachments-stack-card img")).toContain("object-fit: cover;");
    expect(rule("  .message-attachments-stack-card img", shared + 1)).toContain("object-fit: contain;");
    expect(rule(".message-attachments-stack-card")).toContain("background-color: var(--surface-sunken);");
  });
});
