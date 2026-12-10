import React, { useEffect, useRef, useState, useCallback, useMemo } from "react";
import type {
  Attachment,
  BotView,
  JobId,
  JobView,
  PlanItem,
  ReactionEmoji,
  ToolCallView,
  WakeupView,
} from "@pibot/protocol";
import {
  ArrowLeft,
  PanelLeftOpen,
  MoreVertical,
  SlidersHorizontal,
  Minimize2,
  History,
  ListTodo,
  Brain,
  Clock,
  Sparkles,
  ChevronDown,
  ChevronRight,
  FolderOpen,
} from "lucide-react";
import type { ApprovalAnswer, ApprovalItem, AskItem, ChatMessage, ConnectionStatus, ConversationKey, HandoverItem, Presence, SecretRequestItem, SilentTurnItem, SubagentItem } from "../types.js";
import { MessageBubble, senderBotOf } from "./MessageBubble.js";
import { BotThreadRow } from "./BotThreadRow.js";
import { BotThreadModal } from "./BotThreadModal.js";
import { useStickToBottom } from "./useStickToBottom.js";
import { useDockedInset } from "./useDockedInset.js";
import { useVirtualMessageList } from "./useVirtualMessageList.js";
import { useNewMessageIds } from "./useNewMessageIds.js";
import { EarlierHistoryEdge } from "./EarlierHistoryEdge.js";
import { useLoadEarlier } from "./useLoadEarlier.js";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";
import { UnreadDivider } from "./UnreadDivider.js";
import { useOpenedUnread, useUnreadDivider, useUnreadDividerRow } from "./useUnreadDivider.js";
import { ApprovalCard } from "./ApprovalCard.js";
import { AskUserCard } from "./AskUserCard.js";
import { SecretRequestCard } from "./SecretRequestCard.js";
import { HandoverCard } from "./HandoverCard.js";
import { ScreenStrip } from "./ScreenStrip.js";
import { SilentTurnHistory } from "./SilentTurnHistory.js";
import { JobBar } from "./JobBar.js";
import { ChatInput, type DraftReference } from "./ChatInput.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { ChatSkeleton } from "./ChatSkeleton.js";
import { AvatarRing } from "./AvatarRing.js";
import { BotPeerAvatar } from "./RoomAvatar.js";
import { botAvatarOf, isInkAccent, mascotAccent } from "./BotAvatar.js";
import { PlanCard } from "./PlanCard.js";
import { ActivityLine } from "./ActivityLine.js";
import { LiveReplyRegion } from "./LiveReplyRegion.js";
import type { DetailsView } from "./ChatDetailsPane.js";
import { retryAfterDeploy } from "../utils/chunkReload.js";

// The details drawer (memory, routines, media) opens on demand; with the settings sections it
// pulls in, it would otherwise ride in the first-screen bundle every chat pays for.
const ChatDetailsPane = React.lazy(
  retryAfterDeploy(() => import("./ChatDetailsPane.js").then((mod) => ({ default: mod.ChatDetailsPane }))),
);
import { useDetailsPresence } from "./useDetailsPresence.js";
import { useEscapeToClose } from "./useEscapeToClose.js";
import { usePageLayout } from "../hooks/usePageLayout.js";
import { useDisplayMode } from "../utils/displayMode.js";
import { useUiStyle } from "../utils/uiStyle.js";
import { MENU_MOTION_MS, useMenuPresence } from "./useMenuPresence.js";
import { formatDividerDay, formatDividerTime, needsDayDivider, needsTimeDivider } from "../utils/format.js";
import { StickyDayPill } from "./StickyDayPill.js";
import { chatRows, messageRowKey } from "../utils/chatView.js";
import { completedReplyAnnouncement } from "../utils/liveAnnouncement.js";
import { bubbleGroupOf, shouldHideUserMeta } from "../utils/bubbleGroups.js";
import {
  conversationWithPeer,
  displayRowKey,
  groupBotThreads,
  type BotThread,
  type DisplayRow,
} from "../utils/botThread.js";
import {
  IDLE_PRESENCE,
  presenceDotClass,
  presenceWithJobs,
  presenceLabel,
  presenceToActivity,
  presenceFromTurnState,
  presenceToTurnState,
} from "../utils/presence.js";
import { Button, IconButton, cx } from "../ui/index.js";
import { useNavigate } from "../router/index.js";
import { ROUTES } from "../router/routes.js";

interface ChatAreaProps {
  /** the open conversation has older messages on the server */
  hasMoreHistory: boolean;
  /** an older page is being fetched */
  loadingEarlier: boolean;
  /** fetch the next older page; the caller ignores it when there is none or one is in flight */
  onLoadEarlier: () => void;
  activeBot: BotView | null;
  bots: BotView[];
  /** true until the bot list and this conversation's history have arrived */
  loading: boolean;
  messages: ChatMessage[];
  toolsMap: Record<string, ToolCallView>;
  jobs: JobView[];
  approvals: ApprovalItem[];
  asks: AskItem[];
  secretRequests: SecretRequestItem[];
  silentTurns: SilentTurnItem[];
  plan: PlanItem[] | null;
  wakeups: WakeupView[];
  connectionStatus: ConnectionStatus;
  streamingMessageId: string | null;
  showSilentHistory: boolean;
  compactPending?: boolean | undefined;
  enterToSend?: boolean;
  modelSupportsImages?: boolean;
  defaultExpandTools?: boolean | undefined;
  sidebarOpen?: boolean;
  onToggleSilentHistory: () => void;
  onToggleSidebar: () => void;
  onCompactContext: () => void;
  onSend: (text: string, attachments?: Attachment[]) => boolean;
  referenceAttachment?: DraftReference | null | undefined;
  onReferenceApplied?: (() => void) | undefined;
  onAbort: () => void;
  onStopJob: (jobId: JobId) => Promise<void>;
  onRespondApproval: (approvalId: string, decision: ApprovalAnswer) => Promise<void>;
  /** owner reaction on an assistant message: same emoji again cancels */
  onReact?: ((messageId: string, emoji: ReactionEmoji) => void) | undefined;
  onDismissApproval?: ((approvalId: string) => void) | undefined;
  onRespondAsk: (askId: string, answer: string) => Promise<void>;
  /** Typed answers to a question, as opposed to tapping an option: the owner's words join the transcript. */
  onAnswerAsk?: ((askId: string, text: string) => Promise<void>) | undefined;
  onRespondSecret: (secretId: string, decision: "provided" | "cancelled", value?: string) => Promise<void>;
  /** Browser hand-overs waiting for the owner in this chat. */
  handovers?: HandoverItem[];
  /** The helper working on a screen whose screen this chat shows, if any (useSubagentActivity). */
  screenRun?: SubagentItem | undefined;
  onRespondHandover?: (handoverId: string, decision: "returned" | "cancelled") => Promise<void>;
  onTakeBrowser?: () => Promise<void>;
  onOpenBrowser?: () => void;
  onOpenLightbox: (url: string, urls?: string[], attachments?: Attachment[]) => void;
  onOpenDocument?: ((attachment: Attachment) => void) | undefined;
  onReconnect: () => void;
  presence?: Presence | undefined;
  onDraftChange: (key: ConversationKey, draft: string) => void;
}

function getRowTimestamp(row: DisplayRow): number {
  return row.kind === "message" ? row.message.createdAt : (row.thread.items[0]?.createdAt ?? 0);
}

/** Module-level so the virtual list's memo keeps its identity across renders. */
function rowKey(row: DisplayRow): string {
  return displayRowKey(row);
}

export const ChatArea: React.FC<ChatAreaProps> = ({
  activeBot,
  bots,
  loading,
  hasMoreHistory,
  loadingEarlier,
  onLoadEarlier,
  messages,
  toolsMap,
  jobs,
  approvals,
  asks,
  secretRequests,
  silentTurns,
  plan,
  wakeups,
  connectionStatus,
  streamingMessageId,
  showSilentHistory,
  compactPending = false,
  enterToSend = true,
  modelSupportsImages = true,
  defaultExpandTools,
  sidebarOpen = true,
  onToggleSilentHistory,
  onToggleSidebar,
  onCompactContext,
  onSend,
  referenceAttachment,
  onReferenceApplied,
  onAbort,
  onStopJob,
  onRespondApproval,
  onReact,
  onDismissApproval,
  onRespondAsk,
  onAnswerAsk,
  onRespondSecret,
  handovers = [],
  screenRun,
  onRespondHandover = async () => { throw new Error("尚未连接到服务器"); },
  onOpenBrowser = () => undefined,
  onTakeBrowser,
  onOpenLightbox,
  onOpenDocument,
  onReconnect,
  presence = IDLE_PRESENCE,
  onDraftChange,
}) => {
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const [editingText, setEditingText] = useState<string | null>(null);
  const pendingAsk = asks[0];
  const sendFromComposer = (text: string, attachments?: Attachment[]): boolean | Promise<boolean> => {
    if (
      pendingAsk !== undefined &&
      text.trim() !== "" &&
      (attachments === undefined || attachments.length === 0)
    ) {
      return (onAnswerAsk ?? onRespondAsk)(pendingAsk.askId, text.trim()).then(() => true);
    }
    return onSend(text, attachments);
  };
  const composerPlaceholder = pendingAsk !== undefined ? "输入回答，或说点别的…" : undefined;
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  // The Telegram-style side drawer, and the page it opens on (null = closed).
  const [details, setDetails] = useState<DetailsView | null>(null);
  const detailsOpen = details !== null;
  // Which control opened the menu: the centre pill (desktop) or the top-right ⋯ (phone).
  const [menuAnchor, setMenuAnchor] = useState<"pill" | "more">("pill");
  const moreBtnRef = useRef<HTMLDivElement>(null);
  const [openThread, setOpenThread] = useState<BotThread | null>(null);

  useEffect(() => {
    setDetails(null);
  }, [activeBot?.id]);

  // In the page layout the list replaces the chat page, so the drawer must not be left open
  // underneath it and reappear the next time the conversation is entered.
  const pageLayout = usePageLayout();
  useEffect(() => {
    if (pageLayout && sidebarOpen) setDetails(null);
  }, [pageLayout, sidebarOpen]);

  const [displayMode] = useDisplayMode();
  const [uiStyle] = useUiStyle();
  // Modern divides the conversation by day, as Telegram does, and floats the day while scrolling;
  // classic keeps a divider with the clock after every quiet half hour.
  const needsDivider = uiStyle === "modern" ? needsDayDivider : needsTimeDivider;
  const formatDivider = uiStyle === "modern" ? formatDividerDay : formatDividerTime;
  // The drawer slides both ways, so it stays mounted for one motion after closing (useDetailsPresence).
  const detailsDrawer = useDetailsPresence(details);
  // Modern menus fold back into their button; classic ones vanish as before.
  const menuPresence = useMenuPresence(moreMenuOpen, uiStyle === "modern" ? MENU_MOTION_MS : 0);
  useEscapeToClose(detailsOpen, () => setDetails(null));
  const toolsByMessageId = useMemo(() => {
    const map = new Map<string, ToolCallView[]>();
    for (const tool of Object.values(toolsMap)) {
      const list = map.get(tool.messageId) ?? [];
      list.push(tool);
      map.set(tool.messageId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.startedAt - b.startedAt);
    }
    return map;
  }, [toolsMap]);

  const chatRowList = useMemo(
    () => chatRows(messages, toolsByMessageId, streamingMessageId, displayMode),
    [messages, toolsByMessageId, streamingMessageId, displayMode],
  );
  const displayRows = useMemo((): DisplayRow[] => {
    if (displayMode === "debug") {
      return chatRowList.map((row) => ({ kind: "message" as const, message: row.message, tools: row.tools }));
    }
    return groupBotThreads(chatRowList, bots);
  }, [chatRowList, displayMode, bots]);
  const lastDisplay = displayRows.at(-1);
  const lastIsThread = lastDisplay?.kind === "thread";
  const presenceBusy = presence.kind !== "idle" && presence.kind !== "waiting";
  const rows = useMemo((): DisplayRow[] => {
    if (!lastIsThread || !presenceBusy || lastDisplay === undefined) return displayRows;
    return [
      ...displayRows.slice(0, -1),
      { kind: "thread", thread: { ...lastDisplay.thread, pending: true } },
    ];
  }, [displayRows, lastIsThread, presenceBusy, lastDisplay]);
  const modalThread =
    openThread === null ? null : (conversationWithPeer(rows, openThread.peerKey) ?? openThread);
  const openPeerBot =
    modalThread === null
      ? undefined
      : bots.find((bot) => bot.id === modalThread.peerBotId || bot.name === modalThread.peerName);
  const stickRowIds = useMemo(() => displayMode === "debug"
    ? messages.map(messageRowKey)
    : rows.flatMap((row) => row.kind === "message" ? [messageRowKey(row.message)] : []),
  [displayMode, messages, rows]);
  // Skip system notes and folded bot threads (which stickRowIds also excludes) so neither landing
  // in the same update hides the owner's own send.
  const lastSpoken = displayRows.findLast(
    (row) => row.kind === "message" && row.message.role !== "system",
  );
  const lastDebugSpoken = displayMode === "debug"
    ? messages.findLast((m) => m.role !== "system")
    : undefined;
  const lastIsOwn =
    displayMode === "debug"
      ? lastDebugSpoken?.role === "user" && lastDebugSpoken.origin !== "bot"
      : lastSpoken?.kind === "message" &&
        lastSpoken.message.role === "user" &&
        lastSpoken.message.origin !== "bot";
  const openedUnread = useOpenedUnread(`bot:${activeBot?.id ?? ""}`, messages);
  const { containerRef, contentRef, isScrolledUp, unreadCount, handleScroll, scrollToBottom } =
    useStickToBottom({
      resetKey: activeBot?.id ?? "",
      rowIds: stickRowIds,
      lastIsOwn: lastIsOwn === true,
    });
  const { bodyRef, dockedRef } = useDockedInset();

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (moreMenuRef.current && !moreMenuRef.current.contains(t) && !moreBtnRef.current?.contains(t)) {
        setMoreMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && moreMenuOpen) {
        setMoreMenuOpen(false);
      }
    };
    if (moreMenuOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    setOpenThread(null);
  }, [activeBot?.id]);

  const rowIds = useMemo(() => rows.map((r) => displayRowKey(r)), [rows]);
  const { anchorKey: unreadAnchor, clear: clearUnreadDivider } = useUnreadDivider({
    resetKey: activeBot?.id ?? "",
    openedAnchorKey: openedUnread === null ? null : messageRowKey(openedUnread),
    messages,
    isScrolledUp,
    unreadCount,
  });
  const unreadDividerRow = useUnreadDividerRow(unreadAnchor, messages, rowIds);
  const jumpToBottom = useCallback(() => {
    clearUnreadDivider();
    scrollToBottom();
  }, [clearUnreadDivider, scrollToBottom]);
  const isEntering = useNewMessageIds(activeBot?.id ?? "", rowIds);
  const checkEarlier = useLoadEarlier({
    resetKey: activeBot?.id ?? "",
    containerRef,
    canLoad: hasMoreHistory && !loadingEarlier && messages.length > 0,
    loading: loadingEarlier,
    count: messages.length,
    onLoadEarlier,
  });

  const {
    virtualItems: visibleRows,
    startIndex,
    topSpacerHeight,
    bottomSpacerHeight,
    isVirtual,
    measureRef,
  } = useVirtualMessageList({
    items: rows,
    getItemKey: rowKey,
    containerRef,
    // Matches .messages-stream's flex gap (4px in debug mode), see chat.css.
    gapPx: displayMode === "debug" ? 4 : 8,
  });

  // Compaction runs for a minute or more; on a phone the avatar ring alone reads as a stall.
  const compacting = presence.kind === "working" && presence.label === "正在压缩";
  // A card at the foot of the stream already asks the question (approve, choose, provide a key).
  const waitingForOwner = approvals.length > 0 || asks.length > 0 || secretRequests.length > 0 || handovers.length > 0;
  // A turn that ended on a background job still reads as work in progress in the status words. A job
  // started in a group waits there, not here (the bar still lists it: it is the bot's to stop).
  const livePresence = presenceWithJobs(presence, jobs.filter((job) => job.roomId === undefined));
  // The turn state cannot expire by itself. When an activity notification was missed or reclaimed,
  // fall back to it so a running turn never loses the line.
  const shownPresence =
    livePresence.kind === "idle" && activeBot !== null && activeBot.state !== "idle"
      ? presenceFromTurnState(activeBot.state, activeBot.id, livePresence)
      : livePresence;
  // Anything but idle is work in progress, thinking and waiting included. In the private chat a card
  // at the foot asks its question while the line says what the bot is doing, so the card never hides it.
  const presenceShown = shownPresence.kind !== "idle";
  // A folded bot exchange hides messages, not the current bot's live activity.
  // Bot mode: typing dots or one short working line.
  // Debug mode already shows the streaming bubble itself; the line fills the gaps (a tool or another bot working).
  const showActivity =
    compacting ||
    compactPending ||
    (presenceShown && (displayMode === "bot" || streamingMessageId === null));
  // One short status word for every busy state (正在输入/思考中/正在回复/tool phrase); never a model call.
  const baseActivityLineText = presenceLabel(shownPresence) || null;
  const activityLineText =
    compactPending && !compacting
      ? `${baseActivityLineText ?? "正在处理"} · 等待压缩`
      : baseActivityLineText;
  const activity = presenceToActivity(shownPresence);
  const lastUserId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "user") return messages[i]!.id;
    }
    return null;
  }, [messages]);

  const { lastAssistantId, previousUserMessage } = useMemo(() => {
    let lastAsst: ChatMessage | null = null;
    let prevUser: ChatMessage | null = null;

    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (!lastAsst && m.role === "assistant") {
        lastAsst = m;
      } else if (lastAsst && m.role === "user") {
        prevUser = m;
        break;
      }
    }

    return {
      lastAssistantId: lastAsst?.id ?? null,
      previousUserMessage: prevUser,
    };
  }, [messages]);

  // Screen readers hear a finished reply once, never the stream: see LiveReplyRegion.
  const liveAnnouncement = useMemo(
    () =>
      completedReplyAnnouncement(
        messages,
        streamingMessageId,
        (message) =>
          bots.find((bot) => bot.id === message.botId)?.name ??
          senderBotOf(message, bots)?.name ??
          activeBot?.name ??
          null,
      ),
    [messages, streamingMessageId, bots, activeBot?.name],
  );

  const handleRetryLastMessage = () => {
    if (previousUserMessage !== null) {
      onSend(previousUserMessage.text, previousUserMessage.attachments);
    }
  };

  // The bot's theme colour paints the owner's bubble and the primary composer button.
  // Resolved once, so the accent and every avatar here match the bot's own mascot, not the
  // shared fallback hexagon a raw empty avatar would draw.
  const activeBotAvatar = botAvatarOf(activeBot);
  const botAccent = mascotAccent(activeBotAvatar);
  const accentStyle = useMemo(
    () => ({ "--bot-accent": botAccent, "--bot-accent-ink": "#ffffff" }) as React.CSSProperties,
    [botAccent],
  );

  // Context usage: warn from 80% (before pi's auto-compaction kicks in), alarm from 90%.
  // An empty chat has nothing to compact, so usage and the compact action stay out of sight.
  const hasConversation = messages.length > 0;
  const contextPercent = hasConversation ? (activeBot?.context?.percent ?? null) : null;
  const contextWarn = contextPercent === null ? null : contextPercent >= 90 ? "is-danger" : contextPercent >= 80 ? "is-warn" : null;
  const statusText = presenceLabel(shownPresence);
  const statusClass = presenceDotClass(shownPresence);

  const handleFillSuggestion = (prompt: string) => {
    setEditingText(prompt);
  };

  const dockedBar = (
    <div className="chat-docked-shell" ref={dockedRef}>
      {/* Outside .chat-docked: its fade mask hid the button, which sits above the strip. */}
      {isScrolledUp && (
        <ScrollToBottomButton
          unreadCount={unreadCount}
          onClick={jumpToBottom}
        />
      )}
    <div className="chat-docked">
      <JobBar jobs={jobs} displayMode={displayMode} onStopJob={onStopJob} />
      {/* The plan is the bot's working checklist: it folds away once the bot stops, and the same
          plan comes back if the next run picks it up again. */}
      <PlanCard items={presence.kind === "idle" ? null : plan} />
      <ChatInput
        botId={activeBot?.id ?? null}
        botName={activeBot?.name}
        botState={presenceToTurnState(presence)}
        placeholder={composerPlaceholder}
        enterToSend={enterToSend}
        modelSupportsImages={modelSupportsImages}
        editingText={editingText}
        onClearEditingText={() => setEditingText(null)}
        onDraftChange={onDraftChange}
        referenceAttachment={referenceAttachment}
        onReferenceApplied={onReferenceApplied}
        onSend={sendFromComposer}
        onAbort={onAbort}
      />
    </div>
    </div>
  );

  const pillMenu =
    menuPresence.mounted && activeBot ? (
<div
                className={cx("chat-pill-menu", menuAnchor === "more" && "is-anchored-right", menuPresence.closing && "is-closing")}
                role="menu"
                aria-label={`${activeBot.name} 选项菜单`}
                aria-hidden={menuPresence.closing || undefined}
              >
                {/* Modern: the header right above already shows who and how; Telegram's menu is only actions. */}
                {uiStyle !== "modern" && (
                  <>
                    <div className="chat-pill-menu-header">
                      <AvatarRing
                        avatar={activeBotAvatar}
                        state={presenceToTurnState(presence)}
                        activity={activity}
                        size="md"
                        gazeScope=".chat-pill-menu"
                      />
                      <div className="chat-pill-menu-info">
                        <span className="chat-pill-menu-title">{activeBot.name}</span>
                        <span className="chat-pill-menu-status">
                          <span className={cx("chat-status-dot", statusClass)} aria-hidden="true" />
                          {statusText || "在线"}
                        </span>
                      </div>
                    </div>
                    <div className="chat-menu-divider" role="separator" />
                  </>
                )}

                <button
                  type="button"
                  className="chat-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setDetails("main");
                  }}
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>查看资料</span>
                </button>

                {hasConversation && (
                  <button
                    type="button"
                    className="chat-menu-item"
                    role="menuitem"
                    disabled={compacting || compactPending}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      // The owner's own action, like a send: its 正在压缩 line and the divider land at the
                      // foot of the list, out of sight for a reader scrolled up even a little.
                      scrollToBottom();
                      onCompactContext();
                    }}
                  >
                    <Minimize2 size={14} aria-hidden="true" />
                    <span>
                      {compacting ? "压缩中…" : compactPending ? "等待压缩…" : "压缩上下文"}
                      {!compacting && !compactPending && contextPercent !== null
                        ? ` (${Math.round(contextPercent)}% 已用)`
                        : ""}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  className="chat-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    if (uiStyle === "modern") setDetails("schedule");
                    else navigate(`${ROUTES.settings.bot(activeBot.id)}#wakeups`);
                  }}
                >
                  <Clock size={14} aria-hidden="true" />
                  <span>{wakeups.length > 0 ? `定时任务 (${wakeups.length})` : "定时任务"}</span>
                </button>

                {displayMode === "debug" && silentTurns.length > 0 && (
                  <button
                    type="button"
                    className="chat-menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onToggleSilentHistory();
                    }}
                  >
                    <History size={14} aria-hidden="true" />
                    <span>后台巡检 ({silentTurns.length})</span>
                  </button>
                )}
              </div>
    ) : null;

  return (
    <main
      className="chat-main has-bot-accent"
      aria-label="聊天会话区域"
      style={accentStyle}
      data-accent-tone={isInkAccent(botAccent) ? "ink" : undefined}
    >
      <div className="chat-floating-header">
        {(!sidebarOpen || typeof window !== "undefined") && (
          <div className="chat-floating-sidebar-trigger">
            <IconButton
              icon={PanelLeftOpen}
              label="展开侧边栏"
              size="sm"
              variant="ghost"
              className="chat-header-toggle-sidebar"
              onClick={onToggleSidebar}
            />
            <IconButton
              icon={ArrowLeft}
              label="返回列表"
              size="sm"
              variant="ghost"
              className="chat-header-back"
              onClick={onToggleSidebar}
            />
          </div>
        )}

        {activeBot ? (
          <div className="chat-header-pill-wrapper" ref={moreMenuRef}>
            <button
              type="button"
              className={cx("chat-header-pill", (moreMenuOpen || detailsOpen) && "is-open")}
              onClick={() => {
                // Classic desktop: the same floating action menu the ⋯ button opens. Otherwise the pill
                // opens the details drawer.
                if (uiStyle === "classic" && !pageLayout) {
                  setMenuAnchor("pill");
                  setMoreMenuOpen((open) => !open);
                  return;
                }
                setDetails((prev) => (prev === null ? "main" : null));
              }}
              aria-expanded={detailsOpen || (uiStyle === "classic" && moreMenuOpen)}
              aria-label={`${activeBot.name} 详情${statusText ? `，${statusText}` : ""}`}
            >
              {uiStyle === "modern" ? (
                <BotPeerAvatar
                  id={activeBot.id}
                  name={activeBot.name}
                  avatar={activeBot.avatar}
                  size={36}
                  state={presenceToTurnState(presence)}
                  activity={activity}
                  gazeScope=".chat-header-pill"
                />
              ) : (
                <AvatarRing
                  avatar={activeBotAvatar}
                  state={presenceToTurnState(presence)}
                  activity={activity}
                  size="sm"
                  gazeScope=".chat-header-pill"
                />
              )}
              <div className="chat-header-info-col">
                <span className="chat-header-pill-name">{activeBot.name}</span>
                <span className={cx("chat-header-subtitle", waitingForOwner && "is-waiting")}>
                  {waitingForOwner
                    ? "等待确认"
                    : compactPending && !compacting
                      ? `${statusText || "正在处理"} · 等待压缩`
                      : statusText || (presence.kind !== "idle" ? "正在处理…" : "在线")}
                </span>
              </div>
              <span className={cx("chat-status-dot", statusClass)} aria-hidden="true" title={statusText || "在线"} />
              {contextWarn !== null && (
                <span className={cx("chat-context-warn", contextWarn)}>
                  上下文 {Math.round(contextPercent ?? 0)}%
                </span>
              )}
              {uiStyle === "classic" ? (
                <ChevronRight
                  size={13}
                  className={cx(
                    "chat-pill-chevron",
                    (detailsOpen || moreMenuOpen) && "is-open",
                  )}
                  aria-hidden="true"
                />
              ) : (
                <ChevronDown
                  size={13}
                  className={cx(
                    "chat-pill-chevron",
                    (detailsOpen || moreMenuOpen) && "is-open",
                  )}
                  aria-hidden="true"
                />
              )}
            </button>

            {menuAnchor === "pill" && pillMenu}
          </div>
        ) : (
          <div className="chat-header-pill chat-header-pill-empty" />
        )}

        {activeBot && (
          <div className="chat-floating-actions-right" ref={moreBtnRef}>
            <button
              type="button"
              className="chat-header-more-btn"
              onClick={() => {
                setMenuAnchor("more");
                setMoreMenuOpen(!moreMenuOpen);
              }}
              aria-expanded={moreMenuOpen}
              aria-label={`${activeBot.name} 更多操作`}
              title="更多操作"
            >
              <MoreVertical size={20} aria-hidden="true" />
            </button>
            {menuAnchor === "more" && pillMenu}
          </div>
        )}
      </div>

      <ConnectionBanner status={connectionStatus} onRetry={onReconnect} />

      {/* The stream is not a live region: a reply is announced once, when it is finished. */}
      <LiveReplyRegion text={liveAnnouncement} />

      {/* Runs nobody was told about are machinery: only debug mode lists them. */}
      <SilentTurnHistory
        items={displayMode === "debug" ? silentTurns : []}
        isOpen={showSilentHistory}
        onToggle={onToggleSilentHistory}
      />

      <div className="chat-workspace-layout">
        <div ref={bodyRef} className={cx("chat-workspace-body", messages.length === 0 ? "is-empty" : "has-messages")}>
        {messages.length === 0 && loading ? (
          <ChatSkeleton />
        ) : !activeBot ? (
          // No chat open: the wallpaper and one quiet hint, as Telegram shows it.
          <div key="none" className="chat-empty-wrapper">
            <span className="chat-select-hint">选择一个助手开始聊天</span>
          </div>
        ) : messages.length === 0 ? (
          <>
          <div key="empty" className="chat-empty-wrapper">
            <div className="chat-empty-center">
              <div className="chat-empty-avatar">
                {uiStyle === "classic" ? (
                  <AvatarRing
                    avatar={activeBotAvatar}
                    state={presenceToTurnState(presence)}
                    activity={activity}
                    size="lg"
                    gazeScope=".chat-empty-wrapper"
                  />
                ) : (
                  <BotPeerAvatar id={activeBot.id} name={activeBot.name} avatar={activeBot.avatar} size={72} gazeScope=".chat-empty-wrapper" />
                )}
              </div>

              <h2 className="chat-empty-greeting">有什么可以帮你？</h2>

              <div className="chat-suggestion-chips">
                <button
                  type="button"
                  className="chat-suggestion-chip"
                  onClick={() => handleFillSuggestion("帮我列个计划，记住我喜欢简短回答，明早提醒我看邮件")}
                >
                  <ListTodo size={14} className="chip-icon" aria-hidden="true" />
                  <span>分步执行计划</span>
                </button>
                <button
                  type="button"
                  className="chat-suggestion-chip"
                  onClick={() => handleFillSuggestion("记住我喜欢简短回答，不要废话")}
                >
                  <Brain size={14} className="chip-icon" aria-hidden="true" />
                  <span>记住偏好</span>
                </button>
                <button
                  type="button"
                  className="chat-suggestion-chip"
                  onClick={() => handleFillSuggestion("明早 9 点提醒我看邮件")}
                >
                  <Clock size={14} className="chip-icon" aria-hidden="true" />
                  <span>设置定时任务</span>
                </button>
              </div>

            </div>
          </div>
          {/* Same element at the same spot as with messages, so the composer never moves or
              remounts when the first message lands. */}
          {dockedBar}
          </>
        ) : (
          <>
            <div
              key="list"
              ref={containerRef}
              className="chat-messages-scroll"
              onScroll={() => {
                handleScroll();
                checkEarlier();
              }}
            >
              <div className={displayMode === "debug" ? "messages-stream is-debug" : "messages-stream"} ref={contentRef}>
                <EarlierHistoryEdge loading={loadingEarlier} more={hasMoreHistory} />
                {isVirtual && (
                  <div
                    style={{ height: topSpacerHeight, width: "100%", flexShrink: 0, overflowAnchor: "none" }}
                    aria-hidden="true"
                  />
                )}
                {visibleRows.map((row, localIdx) => {
                  const idx = startIndex + localIdx;
                  const rowId = displayRowKey(row);
                  const withDivider = rowId === unreadDividerRow;
                  const currentRowTime = getRowTimestamp(row);
                  const prevRowTime = idx > 0 && rows[idx - 1] ? getRowTimestamp(rows[idx - 1]!) : 0;
                  const startsDivider = needsDivider(currentRowTime, prevRowTime);
                  const dateDivider = startsDivider ? (
                    <div key={`date-${rowId}`} className="chat-date-separator">
                      <span className="chat-date-pill">{formatDivider(currentRowTime)}</span>
                    </div>
                  ) : null;

                  if (row.kind === "thread") {
                    const peerBot = bots.find(
                      (bot) => bot.id === row.thread.peerBotId || bot.name === row.thread.peerName,
                    );
                    const node = (
                      <BotThreadRow
                        thread={row.thread}
                        {...(peerBot !== undefined ? { peerBot } : {})}
                        onOpen={() => setOpenThread(row.thread)}
                        {...(withDivider ? {} : { measureRef: measureRef(rowId) })}
                        entering={isEntering(rowId)}
                      />
                    );
                    return (
                      <React.Fragment key={rowId}>
                        {dateDivider}
                        {withDivider ? (
                          <div ref={measureRef(rowId)} className="unread-anchor-row">
                            <UnreadDivider />
                            {node}
                          </div>
                        ) : (
                          node
                        )}
                      </React.Fragment>
                    );
                  }
                  const msg = row.message;
                  const msgTools = row.tools;
                  const isStreaming = streamingMessageId === msg.id;
                  const isLastAssistant = msg.id === lastAssistantId;
                  const prev = rows[idx - 1];
                  const next = rows[idx + 1];
                  // Debug mode: one sender header per run of assistant messages, not per message.
                  const startsRun =
                    msg.role === "assistant" &&
                    (idx === 0 || prev?.kind !== "message" || prev.message.role !== "assistant");
                  // Decided from the full row list, not a :has() selector: rows mount and unmount
                  // as the list scrolls, and a CSS neighbour test flipped the meta row's height
                  // every frame, which is what made the copy/retry buttons jitter.
                  const endsBurst = next?.kind !== "message" || next.message.role !== "assistant";

                  // A time divider breaks the run: the reply under it starts its own bubble, tail corner included.
                  const isPrevSame =
                    !startsDivider &&
                    prev?.kind === "message" &&
                    prev.message.role === msg.role &&
                    (msg.role !== "assistant" || prev.message.botId === msg.botId);
                  const isNextSame =
                    next?.kind === "message" &&
                    next.message.role === msg.role &&
                    (msg.role !== "assistant" || next.message.botId === msg.botId) &&
                    !needsDivider(getRowTimestamp(next), currentRowTime);
                  const bubbleGroup = bubbleGroupOf(isPrevSame, isNextSame);
                  const hideMeta =
                    msg.role === "user"
                      ? shouldHideUserMeta(
                          isNextSame,
                          msg.delivery,
                          next?.kind === "message" ? next.message.delivery : undefined,
                        )
                      : !endsBurst;

                  const bubble = (
                    <MessageBubble
                      key={rowId}
                      layout="dm"
                      group={bubbleGroup}
                      measureRef={withDivider ? undefined : measureRef(rowId)}
                      entering={isEntering(rowId)}
                      message={msg}
                      tools={msgTools}
                      isStreaming={isStreaming}
                      botName={activeBot?.name}
                      botAvatar={activeBot?.avatar}
                      senderBot={senderBotOf(msg, bots)}
                      isLastAssistant={isLastAssistant}
                      showSenderHeader={displayMode === "debug" && startsRun}
                      hideMeta={hideMeta}
                      defaultExpandTools={defaultExpandTools}
                      displayMode={displayMode}
                      onReact={onReact}
                      onOpenLightbox={onOpenLightbox}
                      onOpenDocument={onOpenDocument}
                      onEditMessage={(txt) => setEditingText(txt)}
                      onRetryMessage={
                        msg.role === "user"
                          ? () => onSend(msg.text, msg.attachments)
                          : handleRetryLastMessage
                      }
                      receipt={
                        presence.kind === "received" && msg.id === lastUserId ? "received" : undefined
                      }
                      queuedActivityLabel={
                        msg.role === "user" && msg.delivery === "queued" ? activityLineText ?? undefined : undefined
                      }
                    />
                  );
                  return (
                    <React.Fragment key={rowId}>
                      {dateDivider}
                      {withDivider ? (
                        <div ref={measureRef(rowId)} className="unread-anchor-row">
                          <UnreadDivider />
                          {bubble}
                        </div>
                      ) : (
                        bubble
                      )}
                    </React.Fragment>
                  );
                })}
                {isVirtual && (
                  <div
                    style={{ height: bottomSpacerHeight, width: "100%", flexShrink: 0, overflowAnchor: "none" }}
                    aria-hidden="true"
                  />
                )}

                {approvals.map((appr) => (
                  <ApprovalCard
                    key={appr.approvalId}
                    item={appr}
                    onRespond={onRespondApproval}
                    onDismiss={onDismissApproval}
                  />
                ))}

                {asks.map((ask) => (
                  <AskUserCard
                    key={ask.askId}
                    item={ask}
                    onRespond={onRespondAsk}
                  />
                ))}

                {secretRequests.map((request) => (
                  <SecretRequestCard
                    key={request.secretId}
                    item={request}
                    onRespond={onRespondSecret}
                  />
                ))}

                {handovers.map((item) => (
                  <HandoverCard key={item.handoverId} item={item} onOpen={onOpenBrowser} onRespond={onRespondHandover} />
                ))}

                {/* Zero-height slot: the line floats in the list padding instead of adding a row,
                    so it never pushes the messages above it when the bot starts or stops working. */}
                {/* Both modes share the one 40px slot: the bot mode line and the debug typing
                    bubble never stack, so switching modes does not move the list. */}
                <div className={showActivity ? "activity-slot is-busy" : "activity-slot"}>
                  {showActivity && (
                    <ActivityLine bot={activeBot} text={activityLineText} runKey={activeBot?.id} activity={activity} />
                  )}
                </div>

              </div>
            </div>
            {uiStyle === "modern" && <StickyDayPill containerRef={containerRef} />}

            {dockedBar}
          </>
        )}
        </div>

        {activeBot && detailsDrawer.view !== null && (
          <>
            {/* Not a control: the transparent layer closes the drawer on a click and Escape already
                closes it, so it must not sit in the Tab order or draw a focus ring around the chat. */}
            <div
              className={cx("chat-details-backdrop", detailsDrawer.closing && "is-closing")}
              onClick={() => setDetails(null)}
              aria-hidden="true"
            />
            <React.Suspense fallback={null}>
              <ChatDetailsPane
                key={detailsDrawer.view}
                initialView={detailsDrawer.view}
                closing={detailsDrawer.closing}
                bot={activeBot}
                presence={presence}
                wakeups={wakeups}
                silentTurns={silentTurns}
                onClose={() => setDetails(null)}
                onToggleSilentHistory={onToggleSilentHistory}
              />
            </React.Suspense>
          </>
        )}

        {/* Beside the conversation, not in it: shows itself only while a helper works on a screen or waits on the owner. */}
        {activeBot && (
          <ScreenStrip key={activeBot.id} botId={activeBot.id} handover={handovers[0]} run={screenRun} onOpenBrowser={onOpenBrowser} onTakeBrowser={onTakeBrowser} />
        )}
      </div>
      <BotThreadModal
        open={modalThread !== null}
        thread={modalThread}
        selfBot={activeBot}
        {...(openPeerBot !== undefined ? { peerBot: openPeerBot } : {})}
        onClose={() => setOpenThread(null)}
        onOpenLightbox={onOpenLightbox}
        onOpenDocument={onOpenDocument}
      />
    </main>
  );
};
