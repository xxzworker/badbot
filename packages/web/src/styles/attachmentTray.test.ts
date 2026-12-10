import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./chat.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The body of the phone block that restyles the composer's pending attachments. */
function phoneTray(): string {
  const start = css.search(/@media \(max-width: 768px\) \{\s*\.composer-attachments-row \{/);
  expect(start).toBeGreaterThan(-1);
  const end = css.indexOf("\n}\n", start);
  return css.slice(start, end);
}

describe("composer attachment tray on phones", () => {
  it("is one sideways-scrolling row of 64px tiles", () => {
    const tray = phoneTray();
    expect(tray).toMatch(/\.composer-attachments-row \{[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;/);
    expect(tray).toMatch(/\.composer-attachment-chip\.is-file \{[^}]*height: 64px;/);
    expect(tray).toMatch(/\.composer-attachment-chip:not\(\.is-file\) \{[^}]*width: 64px;/);
  });

  it("shows a picture without its file name and removes it from a corner badge", () => {
    const tray = phoneTray();
    expect(tray).toMatch(/\.composer-attachment-chip:not\(\.is-file\) \.attachment-chip-info \{[^}]*display: none;/);
    expect(tray).toMatch(/\.btn-remove-attachment \{[^}]*position: absolute;[^}]*top: 4px;[^}]*right: 4px;/);
  });

  it("leaves the desktop chips alone", () => {
    // The base rule outside the phone block still lays chips out as wrapped pills.
    expect(css).toMatch(/\.composer-attachments-row \{\s*display: flex;\s*flex-wrap: wrap;/);
  });
});

describe("composer file card on phones", () => {
  it("is as wide as its name, capped well short of the composer", () => {
    const start = css.search(/@media \(max-width: 768px\) \{\s*\.composer-attachments-row \{/);
    const tray = css.slice(start, css.indexOf("\n}\n", start));
    expect(tray).toMatch(/\.composer-attachment-chip\.is-file \{\s*width: auto;\s*max-width: 160px;/);
  });
});
