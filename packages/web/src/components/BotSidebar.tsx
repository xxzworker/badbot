import React, { useRef, useState, useEffect, useLayoutEffect, useMemo, useCallback } from "react";
import type { BotId, BotView, RoomId, RoomView } from "@pibot/protocol";
import {
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Bot,
  Plug,
  Plus,
  Users,
  SquarePen,
  Bell,
  BellOff,
  Check,
  type LucideIcon,
} from "lucide-react";
import { formatListTime } from "../utils/format.js";
import { formatWakeupWhen } from "../utils/wakeupFormat.js";
import { api } from "../api/index.js";
import { formatUnreadCount } from "../utils/unread.js";
import { useAuth } from "../auth/AuthContext.js";
import { useBranding } from "../branding/BrandingContext.js";
import { useNavigate, usePathname } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { StackedAvatars } from "./StackedAvatars.js";
import { RoomAvatar, BotPeerAvatar, roomMembers } from "./RoomAvatar.js";
import { pageLayoutQuery, usePageLayout } from "../hooks/usePageLayout.js";
import { useMenuFocus } from "../hooks/useMenuFocus.js";
import { useUiStyle } from "../utils/uiStyle.js";
import { Button, IconButton, Avatar, EmptyState, useToast, cx } from "../ui/index.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";
import { CreateBotDialog } from "./CreateBotDialog.js";
import { BotSidebarSkeleton } from "./BotSidebarSkeleton.js";
import { retryAfterDeploy } from "../utils/chunkReload.js";
import { MENU_MOTION_MS, useMenuPresence } from "./useMenuPresence.js";

const loadConnectAppsModal = () => import("./ConnectAppsModal.js").then((mod) => ({ default: mod.ConnectAppsModal }));
const loadMobileSearchPanel = () => import("./MobileSearchPanel.js").then((mod) => ({ default: mod.MobileSearchPanel }));
const ConnectAppsModal = React.lazy(retryAfterDeploy(loadConnectAppsModal));
const MobileSearchPanel = React.lazy(retryAfterDeploy(loadMobileSearchPanel));
import type { ConversationKey, Presence } from "../types.js";
import {
  IDLE_PRESENCE,
  isPresenceBusy,
  presenceLabel,
  presenceToActivity,
  presenceToTurnState,
} from "../utils/presence.js";
import { mutedBotsForNotification } from "../utils/mutedBots.js";
import {
  clampContextMenuPosition,
  sidebarContextMenuItems,
  type SidebarContextMenuItem,
  type SidebarContextMenuKind,
} from "../utils/sidebarContextMenu.js";

/**
 * Sidebar live rail inspired by Cloudflare Kumo design language:
 * - Auto-collapses to compact 64px icon rail under insufficient screen/container width (< 1024px).
 * - Smooth hover-to-expand to full 272px rail on desktop without shifting main content.
 * - Geometrical stability: Fixed 64px slot for icons/avatars prevents jitter/jumping.
 * - Single unified DOM tree with CSS width clipping.
 */

/** What opens the search panel (App.tsx handles both keys); the placeholder names the one this platform uses. */
const SEARCH_SHORTCUT = typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

/** How long the in-place phone search stays mounted while it fades out (matches --dur in tokens.css). */
const SEARCH_EXIT_MS = 150;

interface BotSidebarProps {
  bots: BotView[];
  onBotCreated?: ((bot: import("@pibot/protocol").BotConfigView) => void) | undefined;
  /** True until the first state arrives: the list draws placeholder rows instead of the empty state. */
  loading?: boolean | undefined;
  activeBotId: BotId | null;
  rooms?: RoomView[] | undefined;
  activeRoomId?: RoomId | null | undefined;
  isOpen: boolean;
  lastMessages?: Record<BotId, { text: string; time: number }> | undefined;
  lastRoomMessages?: Record<RoomId, { text: string; time: number }> | undefined;
  unreadCounts?: Readonly<Record<ConversationKey, number>> | undefined;
  onMarkRead?: ((key: ConversationKey) => void) | undefined;
  drafts?: Record<BotId, string> | undefined;
  roomDrafts?: Record<RoomId, string> | undefined;
  onSelectBot: (botId: BotId) => void;
  onSelectRoom?: ((roomId: RoomId) => void) | undefined;
  onCreateRoom?: (() => void) | undefined;
  /** Opens the room's edit dialog: the row menu's 群设置 on desktop, where the header has no room menu. */
  onEditRoom?: ((room: RoomView) => void) | undefined;
  onCloseSidebar: () => void;
  onOpenSearch: () => void;
  /** Jump to a conversation or to one of its messages; the phone's in-place search uses the same handler as the ⌘K palette. */
  onSelectSearchMessage?: ((botId: BotId, messageId?: string, roomId?: string, createdAt?: number) => void) | undefined;
  /** Hover or touch on a row: start loading that conversation before the click lands. */
  onPrefetch?: ((key: ConversationKey) => void) | undefined;
  /** Each row's presence, background jobs included (chatListPresence). */
  presenceByKey?: Record<string, Presence> | undefined;
}

/**
 * The row's settings gear is drawn only while its row is hovered or focused (styles/chat.css), so it
 * joins the tab order only then. Selected rows keep it reachable, so the keyboard path stays open.
 */
export function settingsButtonTabIndex(selected: boolean, rowActive: boolean): number {
  return selected || rowActive ? 0 : -1;
}

/** Per style: the modern list starts wider, and a width saved for the classic rail would shrink it. */
function sidebarWidthKey(uiStyle: string): string {
  return uiStyle === "modern" ? "pibot.sidebarWidth.modern" : "pibot.sidebarWidth";
}
const SIDEBAR_WIDTH_DEFAULT = 248;
/** The modern chat list starts as wide as Telegram Web's left column. */
const SIDEBAR_WIDTH_DEFAULT_MODERN = 360;
const SIDEBAR_WIDTH_MIN = 220;
const SIDEBAR_WIDTH_MAX = 420;
const SIDEBAR_RESIZE_STEP = 16;

function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
}

function readSidebarWidth(key: string, fallback: number): number {
  try {
    const stored = Number(localStorage.getItem(key));
    return stored > 0 ? clampSidebarWidth(stored) : fallback;
  } catch {
    return fallback;
  }
}

/** One plain line for the chat list: Markdown marks and line breaks would read as noise there. */
export function formatPreviewText(text: string): string {
  return text
    .replace(/^（离线演示）(?:你说：)?/, "") // the offline demo model's echo prefix
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SidebarPreviewInput {
  busy: boolean;
  active: boolean;
  draft?: string | undefined;
  lastText?: string | undefined;
  fallback: string;
}

/** Busy activity wins; otherwise only an inactive conversation advertises its draft (the row
 * prefixes it with a red 「草稿：」, like Telegram). */
export function sidebarPreviewText(input: SidebarPreviewInput): { text: string; isDraft: boolean } {
  if (input.busy) return { text: input.fallback, isDraft: false };
  const draft = input.draft?.trim().replace(/\s+/g, " ") ?? "";
  if (!input.active && draft !== "") return { text: draft, isDraft: true };
  if (input.lastText) return { text: formatPreviewText(input.lastText), isDraft: false };
  return { text: input.fallback, isDraft: false };
}

/**
 * Sidebar line while a chat is busy: one steady word instead of every thinking/tool/replying
 * step, so the row does not flicker through labels. Waiting (approval etc.) keeps its label.
 */
function railBusyLabel(presence: Presence, actorName?: string): string {
  if (presence.kind === "waiting") return presenceLabel(presence, actorName);
  const name = actorName?.trim() ?? "";
  return name === "" ? "正在处理…" : `${name} 正在处理…`;
}

/** Most recent chat first; `sort` is stable, so chats with no time keep their configured order. */
export function byRecent<T>(items: readonly T[], time: (item: T) => number): T[] {
  return [...items].sort((left, right) => time(right) - time(left));
}

export type SidebarChat = { kind: "bot"; bot: BotView } | { kind: "room"; room: RoomView };

/** The chat list's order: bots and group chats in one list, the most recent first. Keyboard navigation follows it. */
export function sidebarOrder(
  bots: readonly BotView[],
  rooms: readonly RoomView[],
  lastMessages: Readonly<Record<BotId, { time: number }>> | undefined,
  lastRoomMessages: Readonly<Record<RoomId, { time: number }>> | undefined,
): SidebarChat[] {
  const chats: Array<SidebarChat & { time: number }> = [
    ...bots.map((bot) => ({
      kind: "bot" as const,
      bot,
      time: Math.max(bot.lastMessageAt ?? 0, lastMessages?.[bot.id]?.time ?? 0),
    })),
    ...rooms.map((room) => ({
      kind: "room" as const,
      room,
      time: Math.max(room.lastMessageAt ?? 0, lastRoomMessages?.[room.id]?.time ?? 0),
    })),
  ];
  return byRecent(chats, (chat) => chat.time);
}

const BotSidebarComponent: React.FC<BotSidebarProps> = ({
  bots,
  onBotCreated,
  loading = false,
  activeBotId,
  rooms = [],
  activeRoomId,
  isOpen,
  lastMessages,
  lastRoomMessages,
  unreadCounts,
  onMarkRead,
  drafts,
  roomDrafts,
  onSelectBot,
  onSelectRoom,
  onCreateRoom,
  onEditRoom,
  onCloseSidebar,
  onOpenSearch,
  onSelectSearchMessage,
  onPrefetch,
  presenceByKey = {},
}) => {
  const { profile, updateProfile } = useAuth();
  const branding = useBranding();
  const navigate = useNavigate();
  const pathname = usePathname();
  const [timeZone, setTimeZone] = useState<string>();
  const hasWakeups = bots.some((bot) => bot.nextWakeupAt !== undefined);
  useEffect(() => {
    setTimeZone(undefined);
    if (!hasWakeups) return;
    let cancelled = false;
    // Settings can change the zone while the sidebar stays mounted behind the page.
    api.getTimezone().then((timezone) => {
      if (!cancelled) setTimeZone(timezone.timezone);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [hasWakeups, pathname]);
  const toast = useToast();
  const [uiStyle] = useUiStyle();
  const [menuOpen, setMenuOpen] = useState(false);
  // The 新建 menu is modern-only, so it always folds back into its button.
  const createMenu = useMenuPresence(menuOpen, MENU_MOTION_MS);
  const [rowContextMenu, setRowContextMenu] = useState<{
    kind: SidebarContextMenuKind;
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [rowMenuPosition, setRowMenuPosition] = useState({ x: 8, y: 8 });
  const [createOpen, setCreateOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const connectionsButtonRef = useRef<HTMLButtonElement>(null);
  const connectionsWasOpen = useRef(false);
  useEffect(() => {
    if (!connectionsOpen && connectionsWasOpen.current) connectionsButtonRef.current?.focus();
    connectionsWasOpen.current = connectionsOpen;
  }, [connectionsOpen]);
  // Phone search lives inside the list column: closed → open → one leaving frame → closed.
  const [searchState, setSearchState] = useState<"closed" | "open" | "leaving">("closed");
  const searchTimerRef = useRef<number | null>(null);
  const searchEntryRef = useRef<HTMLButtonElement>(null);
  const restoreSearchFocusRef = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const chatListRef = useRef<HTMLElement>(null);
  // The row settings gear is invisible until its row is hovered or focused. Keep it out of the tab
  // order until then, instead of making keyboard users step onto a button they cannot see.
  const [hoveredBotId, setHoveredBotId] = useState<BotId | null>(null);
  const [focusedBotId, setFocusedBotId] = useState<BotId | null>(null);

  // Narrow = the list collapses. Modern: the page layout (list and chat are separate pages, see
  // hooks/usePageLayout.ts). Classic keeps its own wider breakpoint for the collapsed icon rail.
  const narrowQuery = uiStyle === "modern" ? pageLayoutQuery(uiStyle) : "(max-width: 1023px)";
  const [isNarrow, setIsNarrow] = useState<boolean>(() => typeof window !== "undefined" && window.matchMedia(narrowQuery).matches);

  // Manual pin/collapse override; null = follow the window width. Reset whenever the width
  // crosses the breakpoint, so a wide window always opens the sidebar again.
  const [userPinned, setUserPinned] = useState<boolean | null>(null);

  // Width the user dragged the pinned sidebar to; drives --rail-width for the whole rail.
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    readSidebarWidth(
      sidebarWidthKey(uiStyle),
      uiStyle === "modern" ? SIDEBAR_WIDTH_DEFAULT_MODERN : SIDEBAR_WIDTH_DEFAULT,
    ),
  );
  const [isResizing, setIsResizing] = useState(false);
  const resizeStartRef = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(sidebarWidthKey(uiStyle), String(sidebarWidth));
    } catch {}
  }, [sidebarWidth, uiStyle]);

  // On the root, not the rail: the search panel docks over the rail from outside it.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--rail-width", `${String(sidebarWidth)}px`);
  }, [sidebarWidth]);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    resizeStartRef.current = { x: e.clientX, width: sidebarWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsResizing(true);
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = resizeStartRef.current;
    if (!start) return;
    setSidebarWidth(clampSidebarWidth(start.width + e.clientX - start.x));
  };

  const handleResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeStartRef.current) return;
    resizeStartRef.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setIsResizing(false);
  };

  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      setSidebarWidth((w) => clampSidebarWidth(w - SIDEBAR_RESIZE_STEP));
    } else if (e.key === "ArrowRight") {
      setSidebarWidth((w) => clampSidebarWidth(w + SIDEBAR_RESIZE_STEP));
    } else {
      return;
    }
    e.preventDefault();
  };

  useEffect(() => {
    const media = window.matchMedia(narrowQuery);
    const update = () => {
      setIsNarrow(media.matches);
      setUserPinned(null);
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [narrowQuery]);

  // When width is narrow, auto-collapse unless user explicitly pinned.
  // When width is wide, stay pinned unless user explicitly collapsed.
  // The page layout shows the full list as its own page; the icon rail only makes sense beside the chat.
  const isPhone = usePageLayout();

  const isPinned = userPinned !== null ? userPinned : !isNarrow;
  const isRail = !isPinned && !isPhone;

  // On the phone the list is its own page, so search opens in place over it, as Telegram Web does;
  // the wide layout keeps the ⌘K palette docked over the rail.
  const inlineSearch = isPhone && uiStyle !== "classic";

  const closeSearch = useCallback(() => {
    setSearchState((current) => (current === "open" ? "leaving" : current));
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    const settle = () => {
      searchTimerRef.current = null;
      restoreSearchFocusRef.current = true;
      setSearchState("closed");
    };
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) settle();
    else searchTimerRef.current = window.setTimeout(settle, SEARCH_EXIT_MS);
  }, []);

  const openSearch = useCallback(() => {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setSearchState("open");
  }, []);

  useEffect(() => {
    return () => {
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    };
  }, []);

  // Focus goes back to the field's entry once the panel is gone: while it is mounted the entry is
  // inert, and focus() on an inert element does nothing.
  useEffect(() => {
    if (searchState !== "closed" || !restoreSearchFocusRef.current) return;
    restoreSearchFocusRef.current = false;
    searchEntryRef.current?.focus({ preventScroll: true });
  }, [searchState]);

  // Widening the window past the phone layout hands search back to the palette: do not leave the
  // in-place panel hanging over a list that is no longer a page.
  useEffect(() => {
    if (inlineSearch || searchState === "closed") return;
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setSearchState("closed");
  }, [inlineSearch, searchState]);

  // Reliable hover-to-expand state with smooth delay buffer
  const [isHovered, setIsHovered] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Hover only means something for a mouse. On touch screens the browser fires a synthetic
  // mouseenter on tap and never a mouseleave, which left the sidebar stuck "expanded".
  const handlePointerEnter = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setIsHovered(true);
  };

  const handlePointerLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
    }
    hoverTimerRef.current = setTimeout(() => {
      setIsHovered(false);
    }, 180);
  };

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
      }
    };
  }, []);

  const togglePin = () => setUserPinned(!isPinned);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    if (menuOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [menuOpen]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (searchState !== "closed") {
          closeSearch();
        } else if (menuOpen) {
          setMenuOpen(false);
        } else if (rowContextMenu !== null) {
          setRowContextMenu(null);
        } else if (isOpen) {
          onCloseSidebar();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeSearch, isOpen, menuOpen, onCloseSidebar, rowContextMenu, searchState]);

  const handleNav = (path: string) => {
    setMenuOpen(false);
    // In the page layout "open" means the list page is on screen. Settings and the other pages here
    // float over whatever page opened them, so closing the list would uncover a stale conversation.
    if (!isPhone) onCloseSidebar();
    navigate(path);
  };

  const handleSelectBotClick = (botId: BotId) => {
    onSelectBot(botId);
    if (isPhone) onCloseSidebar();
  };

  const handleSelectRoomClick = (roomId: RoomId) => {
    onSelectRoom?.(roomId);
    if (isPhone) onCloseSidebar();
  };

  /**
   * Telegram Desktop opens a chat when the mouse button goes down, not up: a click is held for
   * ~100 ms, and that is the difference between a switch that feels instant and one that does not.
   * Only a plain left press with a mouse, and not on a button inside the row; touch and keyboard
   * keep opening on click (the click after this press then reselects the same chat, a no-op).
   */
  const openOnPress = (event: React.PointerEvent<HTMLElement>, open: () => void): void => {
    if (event.pointerType !== "mouse" || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("button") !== event.currentTarget && target.closest("button") !== null) return;
    open();
  };

  const userDisplayName = profile?.displayName || "管理员";
  // The modern header has no ☰ menu: the gear opens 设置, and the compose button asks 助手 or 群聊
  // only once a group is possible.
  const canCreateRoom = onCreateRoom !== undefined && bots.length >= 2;

  const sortedChats = useMemo(
    () => sidebarOrder(bots, rooms, lastMessages, lastRoomMessages),
    [bots, rooms, lastMessages, lastRoomMessages],
  );

  const closeRowContextMenu = useCallback(() => {
    setRowContextMenu(null);
  }, []);

  const setBotNotifications = useCallback(
    async (botId: BotId, notificationsOn: boolean): Promise<void> => {
      const muted = profile?.preferences.mutedBots ?? [];
      const next = mutedBotsForNotification(muted, botId, notificationsOn);
      try {
        await updateProfile({ preferences: { mutedBots: next } });
      } catch (reason: unknown) {
        toast.error(reason instanceof Error ? reason.message : "保存通知设置失败");
      }
    },
    [profile?.preferences.mutedBots, updateProfile, toast],
  );

  const rowMenuItems = useMemo(() => {
    if (rowContextMenu === null || uiStyle === "classic") return [];
    const key: ConversationKey = `${rowContextMenu.kind}:${rowContextMenu.id}`;
    const unreadCount = unreadCounts?.[key] ?? 0;
    const bot = rowContextMenu.kind === "bot" ? bots.find((item) => item.id === rowContextMenu.id) : undefined;
    const muted = bot !== undefined && profile?.preferences.mutedBots.includes(bot.id) === true;
    return sidebarContextMenuItems({ kind: rowContextMenu.kind, unreadCount, muted }).map(
      (id): { id: SidebarContextMenuItem; label: string; Icon: LucideIcon } => {
        if (id === "read") return { id, label: "标为已读", Icon: Check };
        if (id === "unmute") return { id, label: "开启通知", Icon: Bell };
        if (id === "mute") return { id, label: "关闭通知", Icon: BellOff };
        if (id === "roomSettings") return { id, label: "群设置", Icon: Settings };
        return { id, label: "助手设置", Icon: Settings };
      },
    );
  }, [bots, profile?.preferences.mutedBots, rowContextMenu, uiStyle, unreadCounts]);

  const handleRowMenuAction = (item: SidebarContextMenuItem) => {
    const context = rowContextMenu;
    closeRowContextMenu();
    if (context === null) return;
    const key: ConversationKey = `${context.kind}:${context.id}`;
    if (item === "read") {
      onMarkRead?.(key);
    } else if ((item === "mute" || item === "unmute") && context.kind === "bot") {
      void setBotNotifications(context.id, item === "unmute");
    } else if (item === "settings" && context.kind === "bot") {
      navigate(ROUTES.settings.bot(context.id));
    } else if (item === "roomSettings" && context.kind === "room") {
      const room = rooms.find((candidate) => candidate.id === context.id);
      if (room !== undefined) onEditRoom?.(room);
    }
  };

  const openRowContextMenu = (kind: SidebarContextMenuKind, id: string, event: React.MouseEvent<HTMLElement>) => {
    if (uiStyle === "classic") {
      if (kind === "bot") navigate(ROUTES.settings.bot(id));
      return;
    }
    event.preventDefault();
    const unreadCount = unreadCounts?.[`${kind}:${id}` as ConversationKey] ?? 0;
    const x = event.clientX;
    const y = event.clientY;
    // A rough height for the first placement (the layout effect re-clamps on the measured size).
    const itemCount = (unreadCount > 0 ? 1 : 0) + (kind === "bot" ? 2 : 1);
    const position = clampContextMenuPosition({
      x,
      y,
      menuWidth: 150,
      menuHeight: 12 + itemCount * 36,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setRowMenuPosition(position);
    setRowContextMenu({ kind, id, x, y });
  };

  // Roving focus shared with the message menu: first item on open, arrows walk, Escape closes, and
  // Enter stays native because every item is a button.
  const rowMenuKeys = useMenuFocus(rowContextMenu !== null && rowMenuItems.length > 0, closeRowContextMenu);

  useLayoutEffect(() => {
    if (rowContextMenu === null || rowMenuKeys.menuRef.current === null) return;
    const rect = rowMenuKeys.menuRef.current.getBoundingClientRect();
    setRowMenuPosition(
      clampContextMenuPosition({
        x: rowContextMenu.x,
        y: rowContextMenu.y,
        menuWidth: rect.width,
        menuHeight: rect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }),
    );
  }, [rowContextMenu, rowMenuItems.length]);

  useEffect(() => {
    if (rowContextMenu === null) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (rowMenuKeys.menuRef.current && !rowMenuKeys.menuRef.current.contains(event.target as Node)) closeRowContextMenu();
    };
    const handleBlur = () => closeRowContextMenu();
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("blur", handleBlur);
    };
  }, [closeRowContextMenu, rowContextMenu]);


  return (
    <div
      className={cx(
        "sidebar-container",
        isOpen && "is-open",
        isRail && "is-rail",
        isPinned && "is-pinned",
        isHovered && "is-hovered",
        isResizing && "is-resizing"
      )}
    >
      {isOpen && (
        <div
          className="sidebar-backdrop"
          onClick={onCloseSidebar}
          aria-label="关闭侧边栏"
          role="button"
          tabIndex={0}
        />
      )}
      <aside
        className={cx(
          "sidebar",
          isOpen ? "is-open" : "is-mobile-closed",
          isRail && "is-icon-rail",
          (isHovered || isPinned) && "is-expanded",
          menuOpen && "is-menu-open"
        )}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        aria-label="Bot 列表导航"
      >
        {/* =================== Top Header =================== */}
        {uiStyle === "classic" ? (
          <>
            <div className="rail-top">
              <div className="rail-brand">
                <button
                  type="button"
                  className="rail-brand-slot"
                  onClick={togglePin}
                  title={isRail ? "固定展开侧边栏" : "折叠侧边栏"}
                  aria-label={isRail ? "固定展开侧边栏" : "折叠侧边栏"}
                >
                  <span className="rail-brand-mark" aria-hidden="true">
                    <img src={branding.logos.svg} alt="" className="bot-mascot" draggable={false} />
                  </span>
                </button>
                <span className="rail-brand-name">{branding.shortName}</span>
              </div>
              <div className="rail-top-actions">
                <IconButton
                  icon={Search}
                  label="搜索对话"
                  size="sm"
                  variant="ghost"
                  className="rail-header-action-btn rail-top-action-search"
                  onClick={onOpenSearch}
                />
                <IconButton
                  icon={Plus}
                  label="新建助手"
                  size="sm"
                  variant="ghost"
                  className="rail-header-action-btn"
                  onClick={() => setCreateOpen(true)}
                />
                {onCreateRoom && bots.length >= 2 && (
                  <IconButton
                    icon={Users}
                    label="新建群聊"
                    size="sm"
                    variant="ghost"
                    className="rail-header-action-btn"
                    onClick={onCreateRoom}
                  />
                )}
              </div>
            </div>
            <button
              type="button"
              className="rail-telegram-search"
              onClick={onOpenSearch}
              aria-label="搜索对话"
              title="搜索对话"
            >
              <Search size={15} className="rail-search-icon" aria-hidden="true" />
              <span className="rail-search-placeholder">搜索</span>
            </button>
          </>
        ) : (
          <div className="rail-modern-header" ref={menuRef}>
            <div className="rail-modern-header-row">
              <button
                type="button"
                className="rail-modern-menu-btn rail-modern-settings-btn"
                onClick={() => handleNav(ROUTES.settings.home)}
                onPointerEnter={() => { void import("../pages/settings/SettingsLayout.js"); }}
                onFocus={() => { void import("../pages/settings/SettingsLayout.js"); }}
                aria-label="设置"
                title="设置"
              >
                <Settings size={20} aria-hidden="true" />
              </button>
              <span className="rail-modern-title">对话</span>
              <button
                type="button"
                className={cx("rail-modern-menu-btn rail-modern-create-btn", menuOpen && "is-active")}
                onClick={() => (canCreateRoom ? setMenuOpen((open) => !open) : setCreateOpen(true))}
                aria-expanded={canCreateRoom ? menuOpen : undefined}
                aria-haspopup={canCreateRoom ? "true" : undefined}
                aria-label="新建"
                title="新建"
              >
                <SquarePen size={20} aria-hidden="true" />
              </button>
            </div>
            <button
              type="button"
              className="rail-telegram-search"
              ref={searchEntryRef}
              onClick={inlineSearch ? openSearch : onOpenSearch}
              onPointerEnter={() => { if (inlineSearch) void loadMobileSearchPanel(); }}
              onFocus={() => { if (inlineSearch) void loadMobileSearchPanel(); }}
              aria-label="搜索对话"
              title="搜索对话"
            >
              <Search size={15} className="rail-search-icon" aria-hidden="true" />
              <span className="rail-search-placeholder">{isPhone ? "搜索" : `搜索 (${SEARCH_SHORTCUT})`}</span>
            </button>
            {createMenu.mounted && canCreateRoom && (
              <div
                className={cx("rail-account-popover rail-modern-menu-popover", createMenu.closing && "is-closing")}
                role="menu"
                aria-label="新建"
                aria-hidden={createMenu.closing || undefined}
              >
                <button
                  type="button"
                  className="rail-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    setCreateOpen(true);
                  }}
                >
                  <Bot size={15} aria-hidden="true" />
                  <span>新建助手</span>
                </button>
                <button
                  type="button"
                  className="rail-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onCreateRoom();
                  }}
                >
                  <Users size={15} aria-hidden="true" />
                  <span>新建群聊</span>
                </button>
              </div>
            )}
          </div>
        )}

        <nav
          ref={chatListRef}
          className="rail-bot-list"
          aria-label="助手列表"
          onScroll={closeRowContextMenu}
        >
          {loading ? (
            <BotSidebarSkeleton />
          ) : (
          <>
          {sortedChats.map((chat) => {
            if (chat.kind === "bot") {
              const bot = chat.bot;
              const isActive = bot.id === activeBotId && !activeRoomId;
              const presence = presenceByKey[`bot:${bot.id}`] ?? IDLE_PRESENCE;
              const busy = isPresenceBusy(presence);
              // Work in a group still shows on the bot's own row, as a hint only: the private
              // window stays idle, since the stop button there must not reach the group's turn.
              const roomTurn = busy ? undefined : rooms.find((r) => r.speakingBotIds.includes(bot.id));
              const lastMsg = lastMessages?.[bot.id];
              const unreadCount = unreadCounts?.[`bot:${bot.id}`] ?? 0;
              const isMuted = profile?.preferences?.mutedBots.includes(bot.id) === true;
              const preview = sidebarPreviewText({
                busy,
                active: isActive,
                draft: drafts?.[bot.id],
                lastText: lastMsg?.text,
                fallback: bot.nextWakeupAt
                  ? timeZone === undefined ? "已安排唤醒" : `下次唤醒 ${formatWakeupWhen(bot.nextWakeupAt, Date.now(), timeZone)}`
                  : "常驻运行",
              });

              return (
                <div
                  key={bot.id}
                  role="button"
                  tabIndex={0}
                  className={cx("rail-bot-row", isActive && "is-selected")}
                  onPointerDown={(e) => openOnPress(e, () => handleSelectBotClick(bot.id))}
                  onClick={() => handleSelectBotClick(bot.id)}
                  onPointerEnter={() => {
                    setHoveredBotId(bot.id);
                    onPrefetch?.(`bot:${bot.id}`);
                  }}
                  onPointerLeave={() => setHoveredBotId((prev) => (prev === bot.id ? null : prev))}
                  onFocus={() => setFocusedBotId(bot.id)}
                  onBlur={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusedBotId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleSelectBotClick(bot.id);
                    }
                  }}
                  onContextMenu={(e) => openRowContextMenu("bot", bot.id, e)}
                  aria-label={`选择 ${bot.name}`}
                  aria-current={isActive ? "page" : undefined}
                >
                  <div className="rail-slot-avatar">
                    <div className="rail-bot-avatar-wrap">
                      {uiStyle === "modern" ? (
                        <BotPeerAvatar
                          id={bot.id}
                          name={bot.name}
                          avatar={bot.avatar}
                          size={54}
                          state={presenceToTurnState(presence)}
                          activity={presenceToActivity(presence)}
                          gazeScope=".rail-bot-row"
                        />
                      ) : (
                        <BotAvatar
                          avatar={botAvatarOf(bot)}
                          state={presenceToTurnState(presence)}
                          activity={presenceToActivity(presence)}
                          gazeScope=".rail-bot-row"
                        />
                      )}
                      {(busy || roomTurn !== undefined) && (
                        <span className="rail-bot-live-dot" aria-hidden="true" />
                      )}
                    </div>
                  </div>
                  <div className="rail-bot-info">
                    <div className="rail-bot-name-row">
                      <span className="rail-bot-name">
                        {bot.name}
                        {isMuted && <BellOff size={13} className="rail-bot-muted-icon" aria-label="已关闭通知" />}
                      </span>
                      <div className="rail-bot-meta-right">
                        {lastMsg && (
                          <span className="rail-bot-time">{formatListTime(lastMsg.time)}</span>
                        )}
                        {!isActive && unreadCount > 0 && (
                          <span className={cx("rail-unread-pill", isMuted && "is-muted")}>
                            {formatUnreadCount(unreadCount)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="rail-bot-preview-row">
                      <span className={cx("rail-bot-preview", (busy || roomTurn !== undefined) && "is-running")}>
                        {preview.isDraft && roomTurn === undefined && <span className="rail-preview-draft">草稿：</span>}
                        {busy
                          ? railBusyLabel(presence)
                          : roomTurn !== undefined
                            ? `在「${roomTurn.name}」里处理…`
                            : preview.text}
                      </span>
                    </div>
                  </div>
                </div>
              );
            }
            const room = chat.room;
            const isActive = room.id === activeRoomId;
            const memberBots = room.memberIds
              .map((id) => bots.find((b) => b.id === id))
              .filter((b): b is BotView => b !== undefined);

            const presence = presenceByKey[`room:${room.id}`] ?? IDLE_PRESENCE;
            // The runtime's speaker and queue are the truth about a room's turns (the chat's own
            // activity line counts them too): they cover the gaps no activity event fills, such
            // as a member's session starting up or a reconnect.
            const turnBotId = room.speakingBotIds[0] ?? room.queue[0];
            const busy = isPresenceBusy(presence) || turnBotId !== undefined;
            const actorId = presence.botId ?? turnBotId;
            const actorName = actorId ? bots.find((b) => b.id === actorId)?.name : undefined;

            const lastMsg = lastRoomMessages?.[room.id];
            const unreadCount = unreadCounts?.[`room:${room.id}`] ?? 0;
            const preview = sidebarPreviewText({
              busy,
              active: isActive,
              draft: roomDrafts?.[room.id],
              lastText: lastMsg?.text,
              fallback: "群聊已就绪",
            });

            return (
              <button
                key={room.id}
                type="button"
                className={cx("rail-room-row", isActive && "is-selected")}
                onPointerDown={(e) => openOnPress(e, () => handleSelectRoomClick(room.id))}
                onClick={() => handleSelectRoomClick(room.id)}
                onPointerEnter={() => onPrefetch?.(`room:${room.id}`)}
                onContextMenu={(e) => openRowContextMenu("room", room.id, e)}
                aria-label={`进入群聊 ${room.name}`}
                aria-current={isActive ? "page" : undefined}
              >
                <div className="rail-slot-avatar">
                  <div className="rail-room-avatar-wrap">
                    <RoomAvatar room={room} members={roomMembers(room, bots)} size={uiStyle === "classic" ? 44 : 54} />
                    {busy && (
                      <span className="rail-bot-live-dot" aria-hidden="true" />
                    )}
                  </div>
                </div>
                <div className="rail-room-info">
                  <div className="rail-room-name-row">
                    <span className="rail-room-name">{room.name}</span>
                    <div className="rail-bot-meta-right">
                      {lastMsg && (
                        <span className="rail-bot-time">{formatListTime(lastMsg.time)}</span>
                      )}
                      {!isActive && unreadCount > 0 && (
                        <span className="rail-unread-pill">
                          {formatUnreadCount(unreadCount)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="rail-room-preview-row">
                    <span
                      className={cx(
                        "rail-room-preview",
                        busy && "is-running"
                      )}
                    >
                      {preview.isDraft && <span className="rail-preview-draft">草稿：</span>}
                      {busy ? railBusyLabel(presence, actorName) : preview.text}
                    </span>
                  </div>
                </div>
              </button>
            );
          })}

          {sortedChats.length === 0 && (
            <div className="rail-empty">
              <EmptyState
                compact
                title="还没有对话，新建一个助手开始聊天"
                action={
                  <Button variant="secondary" icon={Plus} onClick={() => setCreateOpen(true)}>
                    新建助手
                  </Button>
                }
              />
            </div>
          )}
          </>
          )}

        </nav>

        {rowContextMenu !== null && rowMenuItems.length > 0 && (
          <div
            ref={rowMenuKeys.menuRef}
            className="bubble-context-menu sidebar-row-context-menu"
            role="menu"
            aria-label="对话操作"
            style={{ left: rowMenuPosition.x, top: rowMenuPosition.y }}
            onKeyDown={rowMenuKeys.onKeyDown}
            onFocus={rowMenuKeys.onFocus}
          >
            {rowMenuItems.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                className="bubble-context-item"
                role="menuitem"
                onClick={() => handleRowMenuAction(id)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        )}



        {/* =================== Footer User & Settings =================== */}
        {uiStyle === "classic" && (
        <div className="rail-footer">
          <div className="rail-footer-user-row">
            {/* The owner's avatar opens 设置, as modern's gear does. Everything the old menu listed lives
                there: 个人资料 heads the settings nav, 主题 is the first row of 通用 (where 设置 opens on a
                wide screen; a phone opens the section list), 退出登录 is in 登录与安全. */}
            <button
              type="button"
              className="rail-user-profile-btn"
              onClick={() => handleNav(ROUTES.settings.home)}
              onPointerEnter={() => { void import("../pages/settings/SettingsLayout.js"); }}
              onFocus={() => { void import("../pages/settings/SettingsLayout.js"); }}
              aria-label="设置"
              title="设置"
            >
              <div className="rail-slot-avatar">
                <Avatar name={userDisplayName} size={32} />
              </div>
            </button>

            <button
              type="button"
              className="rail-connect-btn"
              ref={connectionsButtonRef}
              aria-haspopup="dialog"
              onPointerEnter={() => { void loadConnectAppsModal(); }}
              onFocus={() => { void loadConnectAppsModal(); }}
              onClick={() => setConnectionsOpen(true)}
            >
              <Plug size={15} aria-hidden="true" />
              <span>连接应用</span>
            </button>
          </div>
        </div>
        )}

        {inlineSearch && searchState !== "closed" && (
          <React.Suspense fallback={null}>
            <MobileSearchPanel
              bots={bots}
              rooms={rooms}
              leaving={searchState === "leaving"}
              onClose={closeSearch}
              onJump={(botId, messageId, roomId, createdAt) => {
                if (onSelectSearchMessage !== undefined) {
                  onSelectSearchMessage(botId, messageId, roomId, createdAt);
                } else if (roomId !== undefined) {
                  onSelectRoom?.(roomId);
                } else {
                  onSelectBot(botId);
                }
              }}
            />
          </React.Suspense>
        )}
      </aside>
      {isPinned && !isPhone && (
        <div
          className="sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧边栏宽度"
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          onKeyDown={handleResizeKeyDown}
        />
      )}
      {uiStyle === "classic" && connectionsOpen && (
        <React.Suspense fallback={null}>
          <ConnectAppsModal
            onClose={() => setConnectionsOpen(false)}
            onManage={() => { setConnectionsOpen(false); handleNav(ROUTES.settings.mcp); }}
          />
        </React.Suspense>
      )}
      <CreateBotDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        existingIds={bots.map((bot) => bot.id)}
        existingBots={bots}
        existingBotsReady={!loading}
        onCreated={onBotCreated}
      />
    </div>
  );
};

export const BotSidebar = React.memo(BotSidebarComponent);
