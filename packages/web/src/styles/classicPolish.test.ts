import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const base = read("base.css");
const ui = read("ui.css");
const chat = read("chat.css");
const settings = read("settings.css");
const sidebar = read("classic-sidebar.css");
const classic = read("classic-workbench.css");

describe("classic polish", () => {
  it("keeps custom webkit scrollbars free of native arrows by gating scrollbar-width under @supports not", () => {
    expect(base).toMatch(/::-webkit-scrollbar-button\s*\{[^}]*display:\s*none;/);
    const listRuleStart = chat.indexOf(".rail-bot-list {");
    const listRule = chat.slice(listRuleStart, chat.indexOf("}", listRuleStart));
    expect(listRule).not.toContain("scrollbar-width");
    expect(chat).toMatch(/@supports not selector\(::-webkit-scrollbar\)[\s\S]*scrollbar-width:\s*thin/);
  });

  it("gives classic sidebar rows comfortable rhythm and a full pill connect button with bottom fade", () => {
    expect(sidebar).toMatch(/:root\[data-ui-style="classic"\] \.rail-bot-list\s*\{[^}]*gap:\s*6px;/);
    expect(sidebar).toMatch(/:root\[data-ui-style="classic"\] \.rail-bot-row,[\s\S]*?height:\s*64px;/);
    expect(sidebar).toMatch(/:root\[data-ui-style="classic"\] \.rail-footer::before\s*\{[^}]*linear-gradient/);
    expect(sidebar).toMatch(/:root\[data-ui-style="classic"\] \.rail-connect-btn\s*\{[^}]*flex:\s*1;[^}]*background:\s*var\(--surface\);/);
  });
  it("lets a wide settings control drop below its label at every width, not only 926-1008px", () => {
    expect(ui).toMatch(/^\.ui-settings-row:not\(\.ui-settings-row--stacked\) \{ flex-wrap: wrap;/m);
    expect(ui).not.toMatch(/@media \(min-width: 926px\) and \(max-width: 1008px\)/);
  });

  it("has no dark-only user bubble colour that outranks the classic accent bubble on a phone", () => {
    expect(chat).not.toMatch(/:root\[data-theme="dark"\] \.user-bubble \{[^}]*background-color/);
  });

  it("keeps small secondary text at 4.5:1 or better: the rail time and the phone settings headings are --muted", () => {
    expect(sidebar).toMatch(/:root\[data-ui-style="classic"\] \.rail-bot-time \{[^}]*color: var\(--muted\);/);
    const phone = settings.slice(settings.lastIndexOf(".settings-nav-group__label {"));
    expect(phone.slice(0, phone.indexOf("}"))).toContain("color: var(--muted);");
  });

  it("gives a mouse a hover on the attach button, file card and header pill, and a press one step darker", () => {
    const start = classic.search(/@media \(hover: hover\) \{\s*:root\[data-ui-style="classic"\] \.composer-plus-btn/);
    expect(start).toBeGreaterThan(-1);
    const block = classic.slice(start, classic.indexOf("\n}\n", start));
    expect(block).toMatch(/\.composer-plus-btn\.ui-icon-btn:hover:not\(:disabled\) \{\s*background-color: var\(--hover\);/);
    expect(block).toMatch(/\.file-card:hover,\s*:root\[data-ui-style="classic"\] \.chat-header-pill:hover \{\s*border-color: var\(--line-strong\);/);
    expect(block).toMatch(/:is\(\.ui-icon-btn, \.composer-plus-btn\.ui-icon-btn\):active:not\(:disabled\)/);
    // The card's press is layered over its surface, never a translucent background-color.
    expect(block).toMatch(/\.file-card:active \{\s*background-image:/);
    expect(block).not.toContain("!important");
  });
});
