import { describe, expect, it } from "vitest";
import { settingsButtonTabIndex } from "./BotSidebar.js";

describe("row settings gear tab order", () => {
  it("stays out of the tab order while its row is at rest", () => {
    expect(settingsButtonTabIndex(false, false)).toBe(-1);
  });

  it("joins the tab order when the row is selected, hovered or focused", () => {
    expect(settingsButtonTabIndex(true, false)).toBe(0);
    expect(settingsButtonTabIndex(false, true)).toBe(0);
  });
});
