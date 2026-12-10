import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

const css = read("./classic-workbench.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** Top-level rules as [selector list, declarations]; @media blocks are unwrapped. */
function rules(source: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const body = source.replace(/@media[^{]*\{([\s\S]*?\}\s*)\}/g, "$1");
  for (const match of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push([(match[1] ?? "").trim(), match[2] ?? ""]);
  }
  return out;
}

/** Splits a selector list on top-level commas, leaving `:is(a, b)` whole. */
function selectorsOf(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

function declarations(selector: string): string {
  const found = rules(css).filter(([sel]) => selectorsOf(sel).includes(selector));
  return found.map(([, decl]) => decl).join(";");
}

describe("classic workbench stylesheet", () => {
  it("is imported after every area file, so it wins at equal weight", () => {
    const imports = [...read("../index.css").matchAll(/@import "([^"]+)"/g)].map((m) => m[1]);
    expect(imports.at(-1)).toBe("./styles/classic-workbench.css");
  });

  it("only styles classic, so the modern workbench is untouched", () => {
    const selectors = rules(css).flatMap(([sel]) => selectorsOf(sel));
    expect(selectors.length).toBeGreaterThan(20);
    for (const selector of selectors) {
      // :where(...) is the same classic root at zero weight (section 12 positions controls with it).
      expect(selector).toMatch(/^(:root(\[data-theme="dark"\])?\[data-ui-style="classic"\]|:where\(:root\[data-ui-style="classic"\]\)) /);
    }
  });

  it("sets messages in 15/22 type on flat bubbles", () => {
    const bubble = declarations(':root[data-ui-style="classic"] .assistant-bubble');
    expect(bubble).toContain("font-size: var(--fs-md)");
    expect(bubble).toContain("line-height: 22px");
    expect(bubble).toContain("box-shadow: none");
    expect(declarations(':root[data-ui-style="classic"] .user-bubble')).toContain("box-shadow: none");
  });

  it("shows dates as quiet text instead of a dark chip", () => {
    const date = declarations(':root[data-ui-style="classic"] .chat-date-pill');
    expect(date).toContain("background: none");
    expect(date).toContain("color: var(--muted)");
  });

  it("keeps cards flat and gives floating layers one shared shadow", () => {
    expect(declarations(':root[data-ui-style="classic"] .ui-settings-group__body')).toContain("box-shadow: none");
    expect(declarations(':root[data-ui-style="classic"] .approval-card:not(.is-resolved)')).toContain("box-shadow: none");
    expect(declarations(':root[data-ui-style="classic"] .composer-container')).toContain("box-shadow: var(--shadow-pill)");
  });

  it("gives the secret input card the classic card language", () => {
    const card = declarations(':root[data-ui-style="classic"] .secret-request-card');
    expect(card).toContain("box-shadow: none");
    expect(card).toContain("border-radius: 14px");
    expect(declarations(':root[data-ui-style="classic"] .secret-request-actions .ui-btn')).toContain("border-radius: var(--r-pill)");
  });

  it("keeps a search entry in the phone list header", () => {
    expect(declarations(':root[data-ui-style="classic"] .rail-top-actions .rail-top-action-search')).toMatch(
      /display: inline-flex !important/,
    );
  });

  it("does not draw a second card inside a folded phone settings group", () => {
    expect(
      declarations(':root[data-ui-style="classic"] .ui-settings-group--foldable > .ui-settings-group__body'),
    ).toContain("border-radius: 0");
    expect(declarations(':root[data-ui-style="classic"] .ui-settings-group--foldable .ui-settings-group__title')).toContain(
      "color: var(--ink)",
    );
  });

  it("hides collapsed grouped user meta rows completely instead of collapsing height to 0", () => {
    const collapsed = declarations(
      ':root[data-ui-style="classic"] .message-row.is-user:is(.is-group-first, .is-group-middle) .user-message-meta:not(:has(.delivery-tag))',
    );
    expect(collapsed).toContain("display: none !important");
    expect(collapsed).not.toContain("height: 0");
  });
});

describe("dark classic tokens", () => {
  const tokens = read("./tokens.css");
  const block = (selector: string): string => {
    const start = tokens.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return tokens.slice(start, tokens.indexOf("}", start));
  };

  it("redefines every ink-alpha the light classic block sets, so states stay visible on dark", () => {
    const light = block(':root[data-ui-style="classic"]');
    const dark = block(':root[data-theme="dark"][data-ui-style="classic"]');
    const inkAlphas = [...light.matchAll(/(--[\w-]+): #1c1c1c[0-9a-f]{2};/g)].map((m) => m[1]);
    expect(inkAlphas).toEqual(expect.arrayContaining(["--hover", "--selected"]));
    for (const name of inkAlphas) expect(dark, `${name ?? ""} needs a dark value`).toContain(`${name ?? ""}:`);
  });
});

describe("settings panel", () => {
  it("does not ring the panel container that takes focus on open", () => {
    expect(read("./settings.css")).toMatch(/\.settings-modal-panel:focus-visible \{\s*outline: none;/);
  });
});
