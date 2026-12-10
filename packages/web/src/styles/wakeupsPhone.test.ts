import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./settings.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The phone block that lays out the bot settings' 定时任务 card and its editor. */
function phoneWakeups(): string {
  const start = css.search(/@media \(max-width: 768px\) \{\s*\.settings-wakeup-actions \{/);
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("\n}\n", start));
}

describe("bot settings 定时任务 on phones", () => {
  it("sits one card gap under the card above, like its neighbours", () => {
    expect(phoneWakeups()).toMatch(/\.settings-wakeups:not\(\.is-compact\) \{\s*margin-top: 8px;/);
  });

  it("adds from rows under the list instead of a lone header button", () => {
    const phone = phoneWakeups();
    expect(phone).toMatch(/\.settings-wakeups:not\(\.is-compact\) \.ui-settings-group__actions \{\s*display: none;/);
    expect(phone).toMatch(/\.settings-wakeup-add--phone \{\s*display: block;/);
    // Outside the phone block the rows stay hidden, so the desktop header buttons are the only way.
    expect(css.slice(0, css.indexOf(phone))).toMatch(/\.settings-wakeup-add--phone \{\s*display: none;/);
  });

  it("keeps a task's lines 4px apart and its status lines 12px off", () => {
    const phone = phoneWakeups();
    expect(phone).toMatch(/\.settings-wakeup-open \{\s*gap: 4px;/);
    expect(phone).toMatch(/\.settings-wakeup-row \{\s*gap: 12px;\s*padding: 16px;/);
    expect(phone).toMatch(/\.settings-wakeup-result \{[^}]*background: var\(--recessed\);/);
  });

  it("gives the row switch a 44px-high tap area", () => {
    expect(phoneWakeups()).toMatch(/\.settings-wakeup-head \.ui-switch::after \{[^}]*inset: -12px -8px;/);
  });

  it("drops the editor's second inset and keeps 每隔 and 单位 on one line", () => {
    const phone = phoneWakeups();
    expect(phone).toMatch(/\.settings-wakeup-dialog \.settings-form-stack \{\s*gap: 12px;\s*padding: 4px 0;/);
    expect(phone).toMatch(/\.settings-wakeup-dialog \.settings-form-grid \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  });
});
