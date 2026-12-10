export type SidebarContextMenuKind = "bot" | "room";

export type SidebarContextMenuItem = "read" | "mute" | "unmute" | "settings" | "roomSettings";

export interface SidebarContextMenuInput {
  kind: SidebarContextMenuKind;
  unreadCount: number;
  muted: boolean;
}

/** The actions a sidebar row can expose for its current state. */
export function sidebarContextMenuItems(input: SidebarContextMenuInput): SidebarContextMenuItem[] {
  const items: SidebarContextMenuItem[] = [];
  if (input.unreadCount > 0) items.push("read");
  // A bot owns a notification switch and a settings page; a room owns its name/members/avatar, which
  // stay reachable from the row even when nothing is unread (the menu used to open empty and so not at all).
  if (input.kind === "bot") {
    items.push(input.muted ? "unmute" : "mute");
    items.push("settings");
  } else {
    items.push("roomSettings");
  }
  return items;
}

export interface ContextMenuPositionInput {
  x: number;
  y: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface ContextMenuPosition {
  x: number;
  y: number;
}

/** Keeps a pointer-opened menu inside the viewport, including a small edge margin. */
export function clampContextMenuPosition(input: ContextMenuPositionInput): ContextMenuPosition {
  const margin = input.margin ?? 8;
  const maxX = Math.max(margin, input.viewportWidth - input.menuWidth - margin);
  const maxY = Math.max(margin, input.viewportHeight - input.menuHeight - margin);
  return {
    x: Math.min(maxX, Math.max(margin, input.x)),
    y: Math.min(maxY, Math.max(margin, input.y)),
  };
}
