import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
  BotId,
  RoomConfigView,
  RoomId,
  RoomView,
} from "@pibot/protocol";
import { BROWSER_SCREEN_ID, BROWSER_SCREEN_PAGE } from "@pibot/protocol";
import { chatReducer, conversationPreview, initialChatState, samePreview } from "./state/chatReducer.js";
import { loadBootstrapSnapshot, saveBootstrapSnapshot } from "./state/bootstrapCache.js";
import { useSnapshotHold } from "./hooks/useSnapshotHold.js";
import type { ChatMessage, ChatState, ConversationKey, SidebarPreview } from "./types.js";
import { chatListPresence, IDLE_PRESENCE, jobsOfChat, samePresence, selectPresence } from "./utils/presence.js";
import type { WsClient } from "./connection/wsClient.js";
import { BotSidebar } from "./components/BotSidebar.js";
import { ChatArea } from "./components/ChatArea.js";
import { RouterProvider, usePathname, useNavigate, suppressHistoryPop } from "./router/index.js";
import { AuthProvider, useAuth } from "./auth/AuthContext.js";
import { BrandingProvider, useBranding } from "./branding/BrandingContext.js";
import { FeedbackProvider, useToast, cx } from "./ui/index.js";
import { AuthGate } from "./auth/AuthGate.js";
import { ROUTES, decodeRouteId, isKnownPath, legacyRedirect } from "./router/routes.js";
import { RouteFallback } from "./pages/RouteFallback.js";
// Static: the chat embeds its strip anyway; noVNC itself still loads on demand.
import { BrowserScreenPage } from "./pages/BrowserScreenPage.js";
import { useSubagentActivity } from "./hooks/useSubagentActivity.js";
import { retryAfterDeploy } from "./utils/chunkReload.js";
import { botViewsFromHttp } from "./utils/listBootstrap.js";
import { hasBlockingOverlay, useChatKeyboard } from "./hooks/useChatKeyboard.js";
import { useLayoutShift } from "./hooks/useLayoutShift.js";
import { loadDraft } from "./utils/drafts.js";
import { useUnreadCounts } from "./hooks/useUnreadCounts.js";
import { useStableRecord } from "./hooks/useStableRecord.js";
import { isPageLayout, usePageLayout } from "./hooks/usePageLayout.js";
import { useSwipeBack } from "./hooks/useSwipeBack.js";
import { useUiStyle } from "./utils/uiStyle.js";
import { WindowCaptionButtons } from "./components/WindowCaptionButtons.js";
import { useLiveEvents } from "./app/useLiveEvents.js";
import { useConversationHistory } from "./app/useConversationHistory.js";
import { useChatSend } from "./app/useChatSend.js";
import { useCardHandlers } from "./app/useCardHandlers.js";
import { useRoomEditor } from "./app/useRoomEditor.js";
import { useViewers } from "./app/useViewers.js";
import { readAndroidNavigatePath } from "./utils/androidBridge.js";

// Settings are an overlay most visits never open; they load on first use. A deploy that pruned
// the chunk reloads into the new build instead of stranding this page (utils/chunkReload.ts).
const SettingsLayout = React.lazy(
  retryAfterDeploy(() =>
    import("./pages/settings/SettingsLayout.js").then((mod) => ({ default: mod.SettingsLayout })),
  ),
);

// A bot's profile page is opened from its chat header, not on load; same lazy chunk as settings use.
const BotProfilePage = React.lazy(
  retryAfterDeploy(() => import("./pages/BotProfilePage.js").then((mod) => ({ default: mod.BotProfilePage }))),
);

const RoomArea = React.lazy(
  retryAfterDeploy(() => import("./components/RoomArea.js").then((mod) => ({ default: mod.RoomArea }))),
);
const RoomModal = React.lazy(
  retryAfterDeploy(() => import("./components/RoomModal.js").then((mod) => ({ default: mod.RoomModal }))),
);
const SearchPalette = React.lazy(
  retryAfterDeploy(() => import("./components/SearchPalette.js").then((mod) => ({ default: mod.SearchPalette }))),
);
const LightBox = React.lazy(
  retryAfterDeploy(() => import("./components/LightBox.js").then((mod) => ({ default: mod.LightBox }))),
);
const DocumentModal = React.lazy(
  retryAfterDeploy(() => import("./components/DocumentModal.js").then((mod) => ({ default: mod.DocumentModal }))),
);

/** The settings chunk is only fetched on first open; show the overlay shell while it arrives. */
const SettingsLoadingFallback: React.FC = () => (
  <div className="settings-modal-overlay" aria-busy="true">
    <div className="settings-modal-backdrop" aria-hidden="true" />
    <div className="settings-modal-panel settings-loading-panel">
      <p className="settings-fallback" role="status">
        正在载入设置…
      </p>
    </div>
  </div>
);

/** The bot opened last in this browser: "/" reopens it and its history is asked for right away. */
const LAST_BOT_KEY = "pibot.lastBot";
/** One empty list, so a conversation held for the server does not re-render on every update. */
const NO_MESSAGES: ChatMessage[] = [];

function readLastBot(): BotId | null {
  try {
    return localStorage.getItem(LAST_BOT_KEY);
  } catch {
    return null;
  }
}

function writeLastBot(botId: BotId): void {
  try {
    localStorage.setItem(LAST_BOT_KEY, botId);
  } catch {
    // Private mode / storage full: "/" falls back to the first bot.
  }
}

// Dev fixtures (?scenario=) exist only on the Vite dev server and in a build made with
// PIBOT_DEV_SCENARIOS=1 (the e2e build, see vite.config.ts). Both flags become literals at build
// time, so a production build has no ?scenario= and no fixtures chunk.
const scenarioParam =
  (import.meta.env.DEV || __PIBOT_DEV_SCENARIOS__) && typeof window !== "undefined"
    ? new URLSearchParams(window.location.search).get("scenario")
    : null;

interface AppViewProps {
  initialState?: ChatState | undefined;
  scenarioName?: string | null | undefined;
}

/** Replaces the URL once; keeps the hash-free target. */
const LegacyRedirect: React.FC<{ to: string }> = ({ to }) => {
  const navigate = useNavigate();
  useEffect(() => {
    navigate(to, { replace: true });
  }, [navigate, to]);
  return null;
};

const AppView: React.FC<AppViewProps> = ({ initialState, scenarioName }) => {
  if (scenarioName === "error") {
    throw new Error("Simulated render crash for ErrorBoundary screenshot");
  }
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    () =>
      initialState ??
      (!scenarioName ? loadBootstrapSnapshot(routeSeed()) : null) ?? { ...initialChatState, ...routeSeed() },
  );
  const liveSyncedRef = useRef(Boolean(initialState));
  const clientRef = useRef<WsClient | null>(null);
  const [searchOpen, setSearchOpen] = useState<false | "all" | "chat">(false);
  const [pendingJump, setPendingJump] = useState<{
    key: string;
    messageId: string;
    createdAt: number;
    status: "waiting" | "fetching" | "fetched";
  } | null>(null);
  const [roomModalOpen, setRoomModalOpen] = useState(false);
  const [roomModalMode, setRoomModalMode] = useState<"create" | "edit">("create");
  const [handoverRevision, setHandoverRevision] = useState(0);
  const [editingRoom, setEditingRoom] = useState<(RoomConfigView & RoomView) | null>(null);
  const roomEditRequest = useRef(0);
  useEffect(() => () => { roomEditRequest.current += 1; }, []);

  const pathname = usePathname();
  const navigate = useNavigate();
  const { profile } = useAuth();
  const branding = useBranding();
  const brandingRef = useRef(branding);
  brandingRef.current = branding;
  const toast = useToast();
  /** The server build this page loaded with, and the one already announced, for the update toast. */
  const loadedServerVersion = useRef<string | undefined>(undefined);
  const promptedServerVersion = useRef<string | undefined>(undefined);

  // Global fallback to prevent browser from navigating to dropped files outside targets
  useEffect(() => {
    const preventDragOver = (e: DragEvent) => {
      e.preventDefault();
    };
    const preventDrop = (e: DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener("dragover", preventDragOver);
    window.addEventListener("drop", preventDrop);
    return () => {
      window.removeEventListener("dragover", preventDragOver);
      window.removeEventListener("drop", preventDrop);
    };
  }, []);

  const createdBots = useRef<string[]>([]);
  const handleBotCreated = useCallback((bot: import("@pibot/protocol").BotConfigView) => {
    createdBots.current.push(bot.id);
    const view = botViewsFromHttp([bot])[0];
    if (view) dispatch({ type: "local.addCreatedBot", bot: view });
  }, []);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Persist a compact snapshot of lists + latest messages so repeat opens render immediately.
  // Not only after the live sync: a page reloaded while the server is down runs on the snapshot, and a
  // message sent from it lives only there until the server is back, so the next reload must find it.
  useEffect(() => {
    if (scenarioName || !state.bootstrapped) return;
    const timer = window.setTimeout(() => {
      saveBootstrapSnapshot(stateRef.current);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [state.bots, state.rooms, state.previews, state.conversations, state.activeBotId, state.activeRoomId, state.bootstrapped, scenarioName]);

  useEffect(() => {
    if (scenarioName) return;
    const flush = (): void => {
      if (stateRef.current.bootstrapped) {
        saveBootstrapSnapshot(stateRef.current);
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, [scenarioName]);

  const hydratedDraftKeysRef = useRef(new Set<ConversationKey>());
  const handleDraftChange = useCallback((key: ConversationKey, draft: string) => {
    if (key.startsWith("room:")) {
      dispatch({ type: "local.setRoomDraft", roomId: key.slice(5), draft });
    } else {
      dispatch({ type: "local.setDraft", botId: key.slice(4), draft });
    }
  }, []);

  // Load persisted drafts once each bot/room becomes known. Direct-chat storage keys remain
  // compatible with older releases; room keys are scoped by their own id.
  useEffect(() => {
    const keys: ConversationKey[] = [
      ...state.bots.map((bot): ConversationKey => `bot:${bot.id}`),
      ...state.rooms.map((room): ConversationKey => `room:${room.id}`),
    ];
    for (const key of keys) {
      if (hydratedDraftKeysRef.current.has(key)) continue;
      hydratedDraftKeysRef.current.add(key);
      const draft = loadDraft(key);
      if (draft === "") continue;
      if (key.startsWith("room:")) {
        dispatch({ type: "local.setRoomDraft", roomId: key.slice(5), draft });
      } else {
        dispatch({ type: "local.setDraft", botId: key.slice(4), draft });
      }
    }
  }, [state.bots, state.rooms]);

  useEffect(() => {
    let nextAt = Infinity;
    let nextKey: ConversationKey | null = null;
    for (const [key, presence] of Object.entries(state.presence)) {
      if (presence.kind !== "received" || presence.until === undefined) continue;
      if (presence.until < nextAt) {
        nextAt = presence.until;
        nextKey = key as ConversationKey;
      }
    }
    if (nextKey === null) return;
    const delay = Math.max(0, nextAt - Date.now());
    const timer = setTimeout(() => {
      dispatch({ type: "local.presenceExpire", key: nextKey });
    }, delay);
    return () => clearTimeout(timer);
  }, [state.presence]);

  const profileRef = useRef(profile);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  // Match /chat/:botId route
  const chatBotIdMatch = pathname.startsWith("/chat/")
    ? decodeRouteId(pathname.replace(/^\/chat\//, "").split("/")[0] || "")
    : null;

  // Switching between conversations is the same page, so it replaces the history entry instead of
  // stacking a new one. Pushing every switch makes a phone's back button walk through all the
  // conversations the owner had open before it finally reaches the list.
  const inConversation = pathname.startsWith("/chat/") || pathname.startsWith("/rooms/");

  // Where settings was opened from: the last list or conversation page seen before it. Closing navigates
  // there explicitly; history.back() lands one entry too far whenever a redirect or a section hop sits between.
  const settingsOrigin = useRef<string | null>(null);
  if (pathname === "/" || inConversation) settingsOrigin.current = pathname;

  // Match /rooms/:roomId route
  const roomIdMatch = pathname.startsWith("/rooms/")
    ? decodeRouteId(pathname.replace(/^\/rooms\//, "").split("/")[0] || "")
    : null;

  // Sync activeBotId with route /chat/:botId
  useEffect(() => {
    if (chatBotIdMatch && chatBotIdMatch !== state.activeBotId) {
      dispatch({ type: "local.selectBot", botId: chatBotIdMatch });
    }
  }, [chatBotIdMatch, state.activeBotId]);

  // Sync activeRoomId with route /rooms/:id
  useEffect(() => {
    if (roomIdMatch && roomIdMatch !== state.activeRoomId) {
      dispatch({ type: "local.selectRoom", roomId: roomIdMatch });
    }
  }, [roomIdMatch, state.activeRoomId]);

  // "/" is the home page. In the page layout that is the bot list, shown full-page; in the wide layout it opens
  // the first bot. Crossing the breakpoint re-runs this, so a list page widened into side-by-side never
  // stays an empty chat beside the list.
  const pageLayout = usePageLayout();
  useEffect(() => {
    if (pathname !== "/") return;
    if (isPageLayout()) {
      dispatch({ type: "local.toggleSidebar", open: true });
      return;
    }
    if (state.bots.length > 0) {
      const last = readLastBot();
      const target = state.bots.find((b) => b.id === last) ?? state.bots[0]!;
      navigate(ROUTES.chat(target.id), { replace: true });
    }
  }, [pathname, state.bots, navigate, pageLayout]);

  // In the page layout the list sits right under every conversation, so back (button, edge swipe or the
  // system gesture) leaves the chat for the list instead of walking to another bot. A conversation
  // opened directly (reload, notification, shared link) gets the list slipped in beneath it.
  useEffect(() => {
    if (!inConversation || !isPageLayout()) return;
    dispatch({ type: "local.toggleSidebar", open: false });
    const entry = window.history.state as { prev?: unknown } | null;
    if (entry?.prev === "/") return;
    const here = window.location.pathname + window.location.search + window.location.hash;
    // Going via "/" even for a tick lets Safari fire popstate and flash the list page.
    suppressHistoryPop(() => {
      window.history.replaceState(entry, "", "/");
      window.history.pushState({ prev: "/" }, "", here);
    });
  }, [pathname, inConversation, pageLayout]);

  useEffect(() => {
    if (state.activeBotId && !scenarioName) writeLastBot(state.activeBotId);
  }, [state.activeBotId, scenarioName]);
  useLiveEvents({
    scenarioName, clientRef, dispatch, setHandoverRevision, stateRef, profileRef, brandingRef, navigate,
  });

  // The desktop app's tray and menu open settings in place instead of reloading the page.
  useEffect(() => window.pibotDesktop?.onNavigate((path) => navigate(path)), [navigate]);
  useEffect(() => {
    const onAndroidNavigate = (event: Event): void => {
      const path = readAndroidNavigatePath(event);
      if (path !== null) navigate(path);
    };
    window.addEventListener("pibotAndroidNavigate", onAndroidNavigate);
    return () => window.removeEventListener("pibotAndroidNavigate", onAndroidNavigate);
  }, [navigate]);

  // 文件 › 新建会话 (Cmd+N) runs the same action as the sidebar's 新建 button, which owns the dialog.
  useEffect(() => {
    const bridge = window.pibotDesktop as
      | (NonNullable<typeof window.pibotDesktop> & { onNewConversation?: (callback: () => void) => () => void })
      | undefined;
    return bridge?.onNewConversation?.(() => {
      if (document.querySelector(".settings-modal-overlay, dialog[open]") !== null) return;
      document.querySelector<HTMLButtonElement>('[aria-label="新建"], [aria-label="新建助手"]')?.click();
    });
  }, []);

  const { loadHistory, loadEarlierHistory } = useConversationHistory({
    state, dispatch, stateRef, clientRef, scenarioName, liveSyncedRef, createdBots,
    loadedServerVersion, promptedServerVersion, toast, readLastBot,
  });

  const activeBot = state.bots.find((b) => b.id === state.activeBotId) ?? null;
  const activeBotId = state.activeBotId;
  const activeRoom = state.rooms.find((r) => r.id === state.activeRoomId) ?? null;
  const activeRoomId = state.activeRoomId;

  const activeKey: ConversationKey | null = inConversation
    ? activeRoomId !== null
      ? `room:${activeRoomId}`
      : activeBotId !== null
        ? `bot:${activeBotId}`
        : null
    : null;

  // Global ⌘K / Ctrl+K (all) and ⌘F / Ctrl+F (active chat) keyboard shortcuts for search. A dialog,
  // a menu or the settings overlay already owns the screen when one is open: search stays shut, so
  // one Escape can never close two layers.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (searchOpen !== false) {
          setSearchOpen(false);
        } else if (!hasBlockingOverlay()) {
          setSearchOpen("all");
        }
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f" && activeKey !== null && !hasBlockingOverlay()) {
        e.preventDefault();
        setSearchOpen("chat");
      }
      if (e.key === "Escape" && searchOpen !== false) {
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [searchOpen, activeKey]);
  const { counts: unreadCounts, markRead } = useUnreadCounts({
    bots: state.bots,
    rooms: state.rooms,
    conversations: state.conversations,
    previews: state.previews,
    activeKey,
    mutedBots: profile?.preferences?.mutedBots,
  });

  // Rebuilt on every state change, kept by identity while no row's status changes: a streamed token
  // must not re-render the whole chat list (on a phone it stays mounted behind the open chat).
  const presenceByKey = useStableRecord(chatListPresence(state), samePresence);
  const activePresence = activeRoomId
    ? selectPresence(state, `room:${activeRoomId}`)
    : activeBotId
      ? selectPresence(state, `bot:${activeBotId}`)
      : IDLE_PRESENCE;

  // Direct bot state
  const botConv = activeBotId ? state.conversations[`bot:${activeBotId}`] : undefined;
  // Rows saved by this browser wait briefly for the server's page, so the list is laid out once.
  const botHeld = useSnapshotHold(activeBotId ? `bot:${activeBotId}` : null, botConv?.cached === true);
  // Until the bot list and the open conversation's history arrive, the chat shows a skeleton, not the empty home.
  const botLoading = !state.bootstrapped || (activeBot !== null && botConv?.historyLoaded !== true) || botHeld;
  const messages = botHeld ? NO_MESSAGES : (botConv?.messages ?? NO_MESSAGES);
  const toolsMap = botConv?.tools ?? {};
  const jobsList = activeBotId ? Object.values(state.jobs[activeBotId] ?? {}) : [];
  const roomJobsList = activeRoomId ? jobsOfChat(state.jobs, `room:${activeRoomId}`) : [];
  // A card belongs to the conversation that opened it: a room's turn never shows up in the direct chat.
  const approvalsList = activeBotId
    ? Object.values(state.approvals).filter((a) => a.botId === activeBotId && a.roomId === undefined)
    : [];
  const asksList = activeBotId
    ? Object.values(state.asks).filter((a) => a.botId === activeBotId && a.roomId === undefined)
    : [];
  const secretRequestsList = activeBotId
    ? Object.values(state.secretRequests).filter((request) => request.botId === activeBotId && request.roomId === undefined)
    : [];
  const handoversList = activeBotId ? Object.values(state.handovers).filter((item) => item.botId === activeBotId) : [];
  const screenRuns = useSubagentActivity(state.subagents, activeBotId).filter((run) => run.screen !== undefined);
  // A hand-over is the browser's: while one waits, the browser helper's screen is the one to show.
  const screenRun =
    (handoversList.length > 0 ? screenRuns.filter((run) => run.screen?.id === BROWSER_SCREEN_ID).at(-1) : undefined) ?? screenRuns.at(-1);
  const silentTurns = activeBotId ? state.silentTurns[activeBotId] ?? [] : [];
  const streamingId = botConv?.streamingMessageId ?? null;
  const showSilent = activeBotId ? !!state.showSilentHistory[activeBotId] : false;
  const compactPending = activeBotId ? !!state.compactPending[activeBotId] : false;

  // Room state
  const roomConv = activeRoomId ? state.conversations[`room:${activeRoomId}`] : undefined;
  const roomHeld = useSnapshotHold(activeRoomId ? `room:${activeRoomId}` : null, roomConv?.cached === true);
  const roomLoading = !state.bootstrapped || (activeRoomId !== null && roomConv?.historyLoaded !== true) || roomHeld;
  const roomMessages = roomHeld ? NO_MESSAGES : (roomConv?.messages ?? NO_MESSAGES);
  const roomToolsMap = roomConv?.tools ?? {};
  const roomStreamingId = roomConv?.streamingMessageId ?? null;

  const roomApprovalsList = useMemo(() => {
    if (!activeRoom) return [];
    return Object.values(state.approvals).filter((a) => a.roomId === activeRoom.id);
  }, [activeRoom, state.approvals]);
  const roomAsksList = useMemo(
    () => (activeRoom ? Object.values(state.asks).filter((a) => a.roomId === activeRoom.id) : []),
    [activeRoom, state.asks],
  );
  const roomSecretRequestsList = useMemo(
    () => (activeRoom ? Object.values(state.secretRequests).filter((r) => r.roomId === activeRoom.id) : []),
    [activeRoom, state.secretRequests],
  );

  const {
    handleSend, handleSendRoom, handleAbort, handleAbortRoom,
    handleResetConversation, handleResetRoom, handleCompact,
  } = useChatSend({
    activeBotId, activeBot, activeRoomId, clientRef, dispatch, toast,
  });

  const handleSelectSearchMessage = useCallback((
    targetBotId: BotId,
    messageId?: string,
    targetRoomId?: string,
    createdAt?: number,
  ) => {
    if (targetRoomId) {
      if (state.activeRoomId !== targetRoomId) {
        dispatch({ type: "local.selectRoom", roomId: targetRoomId });
        navigate(ROUTES.room(targetRoomId), inConversation ? { replace: true } : undefined);
      }
    } else {
      if (state.activeBotId !== targetBotId) {
        dispatch({ type: "local.selectBot", botId: targetBotId });
        navigate(ROUTES.chat(targetBotId), inConversation ? { replace: true } : undefined);
      }
    }
    if (messageId && createdAt !== undefined) {
      const key = targetRoomId ? `room:${targetRoomId}` : `bot:${targetBotId}`;
      setPendingJump({ key, messageId, createdAt, status: "waiting" });
    }
  }, [state.activeRoomId, state.activeBotId, inConversation, navigate]);

  // Scroll to a searched message once its conversation is loaded; when it is older than the loaded
  // window, fetch the page that ends at it first.
  useEffect(() => {
    if (!pendingJump || pendingJump.status === "fetching") return;
    const conv = state.conversations[pendingJump.key];
    if (!conv?.historyLoaded) return;
    const { key, messageId, createdAt } = pendingJump;
    if (conv.messages.some((m) => m.id === messageId)) {
      const frame = requestAnimationFrame(() => {
        const el = document.getElementById(`msg-${messageId}`);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          el.classList.add("flash-highlight");
          setTimeout(() => el.classList.remove("flash-highlight"), 2000);
        }
        setPendingJump(null);
      });
      return () => cancelAnimationFrame(frame);
    }
    const client = clientRef.current;
    if (pendingJump.status === "fetched" || !client) {
      setPendingJump(null);
      return;
    }
    setPendingJump({ ...pendingJump, status: "fetching" });
    const before = createdAt + 1;
    const request = key.startsWith("room:")
      ? client.request({ type: "room.history", roomId: key.slice(5), before })
      : client.request({ type: "chat.history", botId: key.slice(4), before });
    request
      .then((res) => {
        if (res.type === "room.history") {
          dispatch({
            type: "local.mergeRoomHistory",
            roomId: key.slice(5),
            messages: res.messages,
            tools: res.tools,
            hasMore: res.hasMore,
          });
        } else if (res.type === "chat.history") {
          dispatch({
            type: "local.mergeHistory",
            botId: key.slice(4),
            messages: res.messages,
            tools: res.tools,
            hasMore: res.hasMore,
          });
        }
        setPendingJump((p) => (p ? { ...p, status: "fetched" } : null));
      })
      .catch((err) => {
        console.error("Failed to load history around search hit:", err);
        setPendingJump(null);
      });
  }, [pendingJump, state.conversations]);

  const {
    handleStopJob, handleRespondApproval, handleReact, handleDismissApproval,
    handleRespondAsk, handleAnswerAsk, handleRespondSecret, handleRespondHandover, handleTakeBrowser,
  } = useCardHandlers({ activeBotId, activeRoomId, clientRef, dispatch });

  // Stable callbacks, as everything else the memoized chat list gets: see presenceByKey.
  const handleSelectBot = useCallback((botId: BotId) => {
    dispatch({ type: "local.selectBot", botId });
    navigate(ROUTES.chat(botId), inConversation ? { replace: true } : undefined);
  }, [inConversation, navigate]);

  const handleSelectRoom = useCallback((roomId: RoomId) => {
    dispatch({ type: "local.selectRoom", roomId });
    navigate(ROUTES.room(roomId), inConversation ? { replace: true } : undefined);
  }, [inConversation, navigate]);

  const {
    handleCreateRoom, handleEditRoom, handleCreateOrEditRoomSubmit, handleDeleteRoom,
  } = useRoomEditor({
    roomEditRequest, setEditingRoom, setRoomModalMode, setRoomModalOpen, toast,
    roomModalMode, editingRoom, stateRef, dispatch, navigate, activeRoomId, state,
  });

  const handleCloseSidebar = useCallback(() => dispatch({ type: "local.toggleSidebar", open: false }), []);
  const handleOpenSearch = useCallback(() => setSearchOpen("all"), []);


  const handleToggleSidebar = () => {
    // On a phone this is the back arrow: leave the chat for the list the same way a back swipe does.
    if (inConversation && isPageLayout()) {
      const entry = window.history.state as { prev?: unknown } | null;
      if (entry?.prev === "/") window.history.back();
      else navigate("/", { replace: true });
      return;
    }
    dispatch({ type: "local.toggleSidebar" });
  };

  // A left-edge swipe on a phone leaves the conversation exactly like the back arrow does.
  useSwipeBack(inConversation && pageLayout, handleToggleSidebar);

  const handleToggleSilentHistory = () => {
    if (activeBotId) {
      dispatch({ type: "local.toggleSilentHistory", botId: activeBotId });
    }
  };

  const {
    lightboxAttachments, referenceAttachment, handleOpenLightbox, handleCloseLightbox,
    handleUseAsReference, handleReferenceApplied, previewDocument, handleOpenDocument, handleCloseDocument,
  } = useViewers({ dispatch, activeKey });

  const handleReconnect = () => {
    clientRef.current?.connect();
  };

  const currentPlan = activeBotId ? state.plans[activeBotId] ?? null : null;
  const currentWakeups = activeBotId ? state.wakeups[activeBotId] ?? [] : [];

  const lastMessagesByBot = useStableRecord(useMemo(() => {
    const result: Record<BotId, SidebarPreview> = {};
    for (const bot of state.bots) {
      const preview = conversationPreview(state, `bot:${bot.id}`);
      if (preview !== undefined) result[bot.id] = preview;
    }
    return result;
  }, [state.bots, state.conversations, state.previews]), samePreview);

  const lastMessagesByRoom = useStableRecord(useMemo(() => {
    const result: Record<RoomId, SidebarPreview> = {};
    for (const room of state.rooms) {
      const preview = conversationPreview(state, `room:${room.id}`);
      if (preview !== undefined) result[room.id] = preview;
    }
    return result;
  }, [state.rooms, state.conversations, state.previews]), samePreview);

  const isSettingsRoute = pathname.startsWith("/settings");
  // When the settings layer opened, so the loaded layer can pick up the loading shell's entrance (SettingsLayout).
  const settingsOpenedAt = useRef(0);
  if (!isSettingsRoute) settingsOpenedAt.current = 0;
  else if (settingsOpenedAt.current === 0) settingsOpenedAt.current = performance.now();
  const botRoute = /^\/bots\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
  const profileBot = botRoute ? state.bots.find((b) => b.id === decodeRouteId(botRoute[1]!)) ?? null : null;

  // The modern chat shell is the only screen that lays out its own title bar area (macOS desktop: the
  // traffic lights sit inside the chat list card); classic, settings and profile keep the window's top inset.
  const [uiStyle] = useUiStyle();
  const inChatShell = uiStyle !== "classic" && !isSettingsRoute && profileBot === null;
  // Layout effect: the shell attribute decides the traffic-lights inset, and it has to be in the DOM before the
  // first paint of this screen, or the header paints under the traffic lights and then jumps right.
  useLayoutEffect(() => {
    window.pibotDesktop?.setTitlebarInCard?.(inChatShell);
    if (!inChatShell) return;
    document.documentElement.dataset.shell = "chat";
    return () => {
      delete document.documentElement.dataset.shell;
    };
  }, [inChatShell]);

  useLayoutShift();

  useChatKeyboard({
    bots: state.bots,
    rooms: state.rooms,
    lastMessages: lastMessagesByBot,
    lastRoomMessages: lastMessagesByRoom,
    activeBotId: inConversation ? state.activeBotId : null,
    activeRoomId: inConversation ? state.activeRoomId : null,
    disabled: !inConversation || isSettingsRoute || profileBot !== null || roomModalOpen || searchOpen !== false || state.lightboxUrl !== null || previewDocument !== null,
    onSelectBot: handleSelectBot,
    onSelectRoom: handleSelectRoom,
  });

  const draftsByBot = useStableRecord(useMemo(() => {
    const result: Record<BotId, string> = {};
    for (const bot of state.bots) result[bot.id] = state.conversations[`bot:${bot.id}`]?.draft ?? "";
    return result;
  }, [state.bots, state.conversations]));

  const draftsByRoom = useStableRecord(useMemo(() => {
    const result: Record<RoomId, string> = {};
    for (const room of state.rooms) result[room.id] = state.conversations[`room:${room.id}`]?.draft ?? "";
    return result;
  }, [state.rooms, state.conversations]));

  // /me and bare /settings moved into the settings center
  const redirectTo = legacyRedirect(pathname, typeof window !== "undefined" ? window.location.hash : "");
  if (redirectTo !== null) {
    return <LegacyRedirect to={redirectTo} />;
  }

  if (pathname === BROWSER_SCREEN_PAGE) {
    return (
      <BrowserScreenPage
        handover={Object.values(state.handovers)[0]}
        handoverRevision={handoverRevision}
        onRespond={handleRespondHandover}
        onTake={handleTakeBrowser}
        onBack={() => (window.history.length > 1 ? window.history.back() : navigate("/"))}
      />
    );
  }

  const handleCloseSettings = () => {
    const origin = settingsOrigin.current;
    // Back to the conversation it covered. Replace, so the settings entry is swapped out rather than stacked.
    const originExists =
      origin !== null &&
      (origin.startsWith("/chat/")
        ? state.bots.some((bot) => ROUTES.chat(bot.id) === origin)
        : origin.startsWith("/rooms/") && state.rooms.some((room) => ROUTES.room(room.id) === origin));
    if (originExists) {
      // Switch the active conversation in the same commit as the route change. The route-to-active
      // effects run after the first paint, so closing settings used to flash whichever conversation
      // happened to be active for one frame.
      if (origin.startsWith("/chat/")) {
        dispatch({ type: "local.selectBot", botId: decodeURIComponent(origin.slice("/chat/".length)) });
      } else if (origin.startsWith("/rooms/")) {
        dispatch({ type: "local.selectRoom", roomId: decodeURIComponent(origin.slice("/rooms/".length)) });
      }
      navigate(origin, { replace: true });
      return;
    }
    // On a phone settings opens from the list: closing lands back on it, not on whichever
    // conversation happened to be active.
    if (isPageLayout()) {
      navigate("/", { replace: true });
      return;
    }
    if (activeBotId) {
      navigate(ROUTES.chat(activeBotId), { replace: true });
    } else if (state.bots.length > 0) {
      navigate(ROUTES.chat(state.bots[0]!.id), { replace: true });
    } else {
      navigate("/");
    }
  };

  // A URL that names nothing gets one line of explanation instead of the chat shell pretending it is fine.
  const routeFallback =
    !isKnownPath(pathname)
      ? "这页不存在"
      : liveSyncedRef.current &&
          ((chatBotIdMatch !== null && activeBot === null) || (roomIdMatch !== null && activeRoom === null))
        ? "这个对话不存在"
        : null;

  // When settings is opened from the list page on a narrow screen (or loaded directly), the page
  // underneath must remain the list page, not whichever bot conversation is active in the background.
  const isListPageUnderSettings =
    isSettingsRoute &&
    pageLayout &&
    (settingsOrigin.current === "/" || settingsOrigin.current === null);
  const showListPage = pageLayout && (state.sidebarOpen || isListPageUnderSettings);

  return (
    <div className={cx("app-container", showListPage && "is-list-page")}>
      <BotSidebar
        bots={state.bots}
        onBotCreated={handleBotCreated}
        loading={!state.bootstrapped}
        activeBotId={inConversation ? state.activeBotId : null}
        rooms={state.rooms}
        activeRoomId={inConversation ? state.activeRoomId : null}
        isOpen={showListPage}
        lastMessages={lastMessagesByBot}
        lastRoomMessages={lastMessagesByRoom}
        unreadCounts={unreadCounts}
        onMarkRead={markRead}
        drafts={draftsByBot}
        roomDrafts={draftsByRoom}
        onSelectBot={handleSelectBot}
        onSelectRoom={handleSelectRoom}
        onCreateRoom={handleCreateRoom}
        onEditRoom={handleEditRoom}
        onCloseSidebar={handleCloseSidebar}
        onOpenSearch={handleOpenSearch}
        onSelectSearchMessage={handleSelectSearchMessage}
        onPrefetch={loadHistory}
        presenceByKey={presenceByKey}
      />

      {routeFallback !== null ? (
        <RouteFallback message={routeFallback} />
      ) : activeRoom ? (
        <React.Suspense fallback={null}>
          <RoomArea
            room={activeRoom}
            bots={state.bots}
            loading={roomLoading}
            messages={roomMessages}
            hasMoreHistory={roomConv?.hasMoreHistory ?? false}
            loadingEarlier={roomConv?.loadingEarlier ?? false}
            onLoadEarlier={() => activeRoomId && loadEarlierHistory(`room:${activeRoomId}`)}
            toolsMap={roomToolsMap}
            approvals={roomApprovalsList}
            asks={roomAsksList}
            secretRequests={roomSecretRequestsList}
            connectionStatus={state.connection}
            streamingMessageId={roomStreamingId}
            enterToSend={profile?.preferences?.enterToSend ?? true}
            sidebarOpen={state.sidebarOpen}
            onToggleSidebar={handleToggleSidebar}
            onEditRoom={() => void handleEditRoom(activeRoom)}
            onDeleteRoom={handleDeleteRoom}
            onSend={handleSendRoom}
            onDraftChange={handleDraftChange}
            referenceAttachment={referenceAttachment}
            onReferenceApplied={handleReferenceApplied}
            onAbort={handleAbortRoom}
            onRespondApproval={handleRespondApproval}
            onRespondAsk={handleRespondAsk}
            onRespondSecret={handleRespondSecret}
            onDismissApproval={handleDismissApproval}
            onReact={handleReact}
            onOpenLightbox={handleOpenLightbox}
            onOpenDocument={handleOpenDocument}
            onReconnect={handleReconnect}
            presence={activePresence}
            jobs={roomJobsList}
          />
        </React.Suspense>
      ) : (
        <ChatArea
          sidebarOpen={state.sidebarOpen}
          activeBot={activeBot}
          bots={state.bots}
          loading={botLoading}
          messages={messages}
          hasMoreHistory={botConv?.hasMoreHistory ?? false}
          loadingEarlier={botConv?.loadingEarlier ?? false}
          onLoadEarlier={() => activeBotId && loadEarlierHistory(`bot:${activeBotId}`)}
          toolsMap={toolsMap}
          jobs={jobsList}
          approvals={approvalsList}
          asks={asksList}
          secretRequests={secretRequestsList}
          silentTurns={silentTurns}
          plan={currentPlan}
          wakeups={currentWakeups}
          connectionStatus={state.connection}
          streamingMessageId={streamingId}
          showSilentHistory={showSilent}
          compactPending={compactPending}
          enterToSend={profile?.preferences?.enterToSend ?? true}
          modelSupportsImages={true}
          defaultExpandTools={scenarioName === "tools-expanded"}
          onToggleSilentHistory={handleToggleSilentHistory}
          onToggleSidebar={handleToggleSidebar}
          onCompactContext={handleCompact}
          onSend={handleSend}
          onDraftChange={handleDraftChange}
          referenceAttachment={referenceAttachment}
          onReferenceApplied={handleReferenceApplied}
          onAbort={handleAbort}
          onStopJob={handleStopJob}
          onRespondApproval={handleRespondApproval}
          onDismissApproval={handleDismissApproval}
          onRespondAsk={handleRespondAsk}
          onAnswerAsk={handleAnswerAsk}
          onRespondSecret={handleRespondSecret}
          handovers={handoversList}
          screenRun={screenRun}
          onRespondHandover={handleRespondHandover}
          onTakeBrowser={handleTakeBrowser}
          onOpenBrowser={() => navigate(BROWSER_SCREEN_PAGE)}
          onReact={handleReact}
          onOpenLightbox={handleOpenLightbox}
          onOpenDocument={handleOpenDocument}
          onReconnect={handleReconnect}
          presence={activePresence}
        />
      )}

      {roomModalOpen && (
        <React.Suspense fallback={null}>
          <RoomModal
            open={roomModalOpen}
            mode={roomModalMode}
            initialRoom={editingRoom}
            bots={state.bots}
            onClose={() => {
              roomEditRequest.current += 1;
              setRoomModalOpen(false);
              setEditingRoom(null);
            }}
            onSubmit={handleCreateOrEditRoomSubmit}
            onResetRoom={handleResetRoom}
          />
        </React.Suspense>
      )}

      {searchOpen !== false && (
        <React.Suspense fallback={null}>
          <SearchPalette
            open
            scope={searchOpen === "chat" ? (activeKey ?? undefined) : undefined}
            onClose={() => setSearchOpen(false)}
            bots={state.bots}
            rooms={state.rooms}
            activeBotId={state.activeBotId}
            lastMessages={lastMessagesByBot}
            lastRoomMessages={lastMessagesByRoom}
            onSelectMessage={handleSelectSearchMessage}
            onNavigateSettings={(path) => navigate(path)}
          />
        </React.Suspense>
      )}

      {state.lightboxUrl !== null && (
        <React.Suspense fallback={null}>
          <LightBox
            url={state.lightboxUrl}
            urls={state.lightboxUrls}
            attachments={lightboxAttachments}
            onClose={handleCloseLightbox}
            onUseAsReference={inConversation ? handleUseAsReference : undefined}
          />
        </React.Suspense>
      )}

      {previewDocument !== null && (
        <React.Suspense fallback={null}>
          <DocumentModal
            open={previewDocument !== null}
            attachment={previewDocument}
            onClose={handleCloseDocument}
          />
        </React.Suspense>
      )}

      {profileBot && botRoute && (
        <React.Suspense fallback={null}>
          <BotProfilePage
            botId={profileBot.id}
            name={profileBot.name}
            avatar={profileBot.avatar}
            subPage={botRoute[2] ?? ""}
            wakeups={state.wakeups[profileBot.id]}
          />
        </React.Suspense>
      )}

      {isSettingsRoute && (
        <React.Suspense fallback={<SettingsLoadingFallback />}>
          <SettingsLayout
            openedAt={settingsOpenedAt.current}
            onClose={handleCloseSettings}
            onResetConversation={handleResetConversation}
            onBotCreated={handleBotCreated}
          />
        </React.Suspense>
      )}

      <WindowCaptionButtons />
    </div>
  );
};

/**
 * Seed the active conversation from the URL. The route-to-active effects run after the first paint,
 * so a reload of /chat/x would otherwise draw whatever conversation was active for one frame.
 */
export function routeSeed(): { activeBotId?: BotId; activeRoomId?: RoomId; sidebarOpen?: boolean } {
  if (typeof window === "undefined") return {};
  const chat = /^\/chat\/([^/?#]+)/.exec(window.location.pathname);
  const botId = chat?.[1] !== undefined ? decodeRouteId(chat[1]) : null;
  if (botId !== null) return { activeBotId: botId };
  const room = /^\/rooms\/([^/?#]+)/.exec(window.location.pathname);
  const roomId = room?.[1] !== undefined ? decodeRouteId(room[1]) : null;
  if (roomId !== null) return { activeRoomId: roomId };
  // Settings loaded directly on a phone came from no conversation (closing it goes to the list), and "/"
  // loads the list page directly, so the list is the page under it, not whichever bot the bootstrap happens to select.
  if ((window.location.pathname === "/" || window.location.pathname.startsWith("/settings")) && isPageLayout()) {
    return { sidebarOpen: true };
  }
  return {};
}

export const App: React.FC = () => {
  const [devConfig, setDevConfig] = useState<{
    ready: boolean;
    initialState?: ChatState | undefined;
    scenarioName?: string | null | undefined;
  }>(() => {
    if (!scenarioParam) {
      return { ready: true };
    }
    return { ready: false };
  });

  useEffect(() => {
    // The flags again, inline: the bundler drops the import only when the condition is a literal false.
    if ((import.meta.env.DEV || __PIBOT_DEV_SCENARIOS__) && scenarioParam) {
      import("./dev/scenarios.js")
        .then((mod) => {
          const result = mod.getScenarioInitialState(scenarioParam);
          setDevConfig({
            ready: true,
            initialState: result.state,
            scenarioName: result.scenarioName,
          });
        })
        .catch((err) => {
          console.error("Failed to load scenario fixture:", err);
          setDevConfig({ ready: true });
        });
    }
  }, []);

  if (!devConfig.ready) {
    return null;
  }

  return (
    <BrandingProvider>
      <RouterProvider>
        <FeedbackProvider>
          <AuthProvider>
            {devConfig.scenarioName ? (
              <AppView
                initialState={devConfig.initialState}
                scenarioName={devConfig.scenarioName}
              />
            ) : (
              <AuthGate>
                <AppView
                  initialState={devConfig.initialState}
                  scenarioName={devConfig.scenarioName}
                />
              </AuthGate>
            )}
          </AuthProvider>
        </FeedbackProvider>
      </RouterProvider>
    </BrandingProvider>
  );
};
