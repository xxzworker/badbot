import { describe, expect, it } from "vitest";
import { clampContextMenuPosition, sidebarContextMenuItems } from "./sidebarContextMenu.js";

describe("sidebarContextMenuItems", () => {
  it("offers read and notification actions for an unread bot", () => {
    expect(sidebarContextMenuItems({ kind: "bot", unreadCount: 2, muted: false })).toEqual([
      "read",
      "mute",
      "settings",
    ]);
  });

  it("keeps settings for a read bot", () => {
    expect(sidebarContextMenuItems({ kind: "bot", unreadCount: 0, muted: true })).toEqual(["unmute", "settings"]);
  });

  it("always offers a room its settings, so a read room still has a menu", () => {
    expect(sidebarContextMenuItems({ kind: "room", unreadCount: 1, muted: false })).toEqual([
      "read",
      "roomSettings",
    ]);
    expect(sidebarContextMenuItems({ kind: "room", unreadCount: 0, muted: false })).toEqual(["roomSettings"]);
  });
});

describe("clampContextMenuPosition", () => {
  it("clamps both edges while preserving a pointer inside the viewport", () => {
    expect(
      clampContextMenuPosition({
        x: 790,
        y: 590,
        menuWidth: 140,
        menuHeight: 120,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toEqual({ x: 652, y: 472 });
    expect(
      clampContextMenuPosition({
        x: -5,
        y: -3,
        menuWidth: 140,
        menuHeight: 120,
        viewportWidth: 800,
        viewportHeight: 600,
      }),
    ).toEqual({ x: 8, y: 8 });
  });
});
