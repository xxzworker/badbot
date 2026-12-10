import React, { useEffect, useRef, useState, useCallback, useMemo } from "react";
import type {
  Attachment,
  BotView,
  JobView,
  ReactionEmoji,
  RoomView,
  ToolCallView,
} from "@pibot/protocol";
import {
  ArrowLeft,
  PanelLeftOpen,
  MoreVertical,
  Pencil,
  Trash2,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import type { ApprovalAnswer, ApprovalItem, AskItem, ChatMessage, ConnectionStatus, ConversationKey, Presence, SecretRequestItem } from "../types.js";
import { MessageBubble, senderBotOf } from "./MessageBubble.js";
import { useStickToBottom } from "./useStickToBottom.js";
import { useDockedInset } from "./useDockedInset.js";
import { useVirtualMessageList } from "./useVirtualMessageList.js";
import { useNewMessageIds } from "./useNewMessageIds.js";
import { EarlierHistoryEdge } from "./EarlierHistoryEdge.js";
import { useLoadEarlier } from "./useLoadEarlier.js";
import { ScrollToBottomButton } from "./ScrollToBottomButton.js";
import { UnreadDivider } from "./UnreadDivider.js";
import { useOpenedUnread, useUnreadDivider, useUnreadDividerRow } from "./useUnreadDivider.js";
import { useDisplayMode } from "../utils/displayMode.js";
import { useUiStyle } from "../utils/uiStyle.js";
import { MENU_MOTION_MS, useMenuPresence } from "./useMenuPresence.js";
import { shouldHideUserMeta } from "../utils/bubbleGroups.js";
import { chatRows, messageRowKey } from "../utils/chatView.js";
import { completedReplyAnnouncement } from "../utils/liveAnnouncement.js";
import {
  IDLE_PRESENCE,
  presenceDotClass,
  presenceLabel,
  presenceToActivity,
  presenceToTurnState,
  presenceWithJobs,
  showsStatusLine,
} from "../utils/presence.js";
import { ActivityLine } from "./ActivityLine.js";
import { LiveReplyRegion } from "./LiveReplyRegion.js";
import { ApprovalCard } from "./ApprovalCard.js";
import { AskUserCard } from "./AskUserCard.js";
import { SecretRequestCard } from "./SecretRequestCard.js";
import { ChatInput, type DraftReference } from "./ChatInput.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { ChatSkeleton } from "./ChatSkeleton.js";
import { StackedAvatars } from "./StackedAvatars.js";
import { RoomAvatar } from "./RoomAvatar.js";
import { Button, IconButton, useConfirm, cx } from "../ui/index.js";

interface RoomAreaProps {
  /** the open conversation has older messages on the server */
  hasMoreHistory: boolean;
  /** an older page is being fetched */
  loadingEarlier: boolean;
  /** fetch the next older page; the caller ignores it when there is none or one is in flight */
  onLoadEarlier: () => void;
  room: RoomView;
  bots: BotView[];
  /** true until the room's history has arrived */
  loading: boolean;
  messages: ChatMessage[];
  toolsMap: Record<string, ToolCallView>;
  approvals: ApprovalItem[];
  /** ask_user and request_secret cards this room's turns opened */
  asks: AskItem[];
  secretRequests: SecretRequestItem[];
  connectionStatus: ConnectionStatus;
  streamingMessageId: string | null;
  enterToSend?: boolean;
  sidebarOpen?: boolean;
  onToggleSidebar: () => void;
  onEditRoom: () => void;
  onDeleteRoom: () => void;
  onSend: (text: string, attachments?: Attachment[]) => boolean;
  onDraftChange: (key: ConversationKey, draft: string) => void;
  referenceAttachment?: DraftReference | null | undefined;
  onReferenceApplied?: (() => void) | undefined;
  onAbort: () => void;
  onRespondApproval: (approvalId: string, decision: ApprovalAnswer) => Promise<void>;
  onRespondAsk: (askId: string, answer: string) => Promise<void>;
  onRespondSecret: (secretId: string, decision: "provided" | "cancelled", value?: string) => Promise<void>;
  /** owner reaction on an assistant message: same emoji again cancels */
  onReact?: ((messageId: string, emoji: ReactionEmoji) => void) | undefined;
  onDismissApproval?: ((approvalId: string) => void) | undefined;
  onOpenLightbox: (url: string, urls?: string[], attachments?: Attachment[]) => void;
  onOpenDocument?: ((attachment: Attachment) => void) | undefined;
  onReconnect: () => void;
  presence?: Presence | undefined;
  /** Running background jobs started from this room: its result lands here, so the room waits on it. */
  jobs?: readonly JobView[] | undefined;
}

const NO_JOBS: readonly JobView[] = [];

/** Module-level so the virtual list's memo keeps its identity across renders. */
function rowKey(row: { message: { id: string; clientId?: string } }): string {
  return messageRowKey(row.message);
}

export const RoomArea: React.FC<RoomAreaProps> = ({
  room,
  bots,
  loading,
  hasMoreHistory,
  loadingEarlier,
  onLoadEarlier,
  messages,
  toolsMap,
  approvals,
  asks,
  secretRequests,
  connectionStatus,
  streamingMessageId,
  enterToSend = true,
  sidebarOpen = true,
  onToggleSidebar,
  onEditRoom,
  onDeleteRoom,
  onSend,
  onDraftChange,
  referenceAttachment,
  onReferenceApplied,
  onAbort,
  onRespondApproval,
  onRespondAsk,
  onRespondSecret,
  onReact,
  onDismissApproval,
  onOpenLightbox,
  onOpenDocument,
  onReconnect,
  presence: turnPresence = IDLE_PRESENCE,
  jobs = NO_JOBS,
}) => {
  // A job started here reads as work in progress in the status line, as in the 1:1 chat. The composer
  // keeps the turn's own state: a job is not a turn the stop button could end.
  const presence = presenceWithJobs(turnPresence, jobs);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();

  const [editingText, setEditingText] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<"pill" | "more">("pill");
  const moreBtnRef = useRef<HTMLDivElement>(null);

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

  const [displayMode] = useDisplayMode();
  const [uiStyle] = useUiStyle();
  // Modern menus fold back into their button; classic ones vanish as before.
  const menuPresence = useMenuPresence(moreMenuOpen, uiStyle === "modern" ? MENU_MOTION_MS : 0);
  const rows = useMemo(
    () => chatRows(messages, toolsByMessageId, streamingMessageId, displayMode),
    [messages, toolsByMessageId, streamingMessageId, displayMode],
  );
  const rowIds = useMemo(() => rows.map((r) => messageRowKey(r.message)), [rows]);
  const lastSpoken = rows.findLast((row) => row.message.role !== "system");
  const lastIsOwn = lastSpoken?.message.role === "user" && lastSpoken.message.origin !== "bot";

  const openedUnread = useOpenedUnread(`room:${room.id}`, messages);
  const { containerRef, contentRef, isScrolledUp, unreadCount, handleScroll, scrollToBottom } =
    useStickToBottom({
      resetKey: room.id,
      rowIds,
      lastIsOwn,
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

  const { anchorKey: unreadAnchor, clear: clearUnreadDivider } = useUnreadDivider({
    resetKey: room.id,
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
  const isEntering = useNewMessageIds(room.id, rowIds);
  const checkEarlier = useLoadEarlier({
    resetKey: room.id,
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

  const memberBots = useMemo(() => {
    return room.memberIds
      .map((id) => bots.find((b) => b.id === id))
      .filter((b): b is BotView => b !== undefined);
  }, [room.memberIds, bots]);

  // Several members can be working at once; the line names the one that started last.
  const speakingBotId = room.speakingBotIds.at(-1);
  const speakingBot = useMemo(() => {
    return speakingBotId ? bots.find((b) => b.id === speakingBotId) ?? null : null;
  }, [speakingBotId, bots]);

  // Stable identity so a bubble's memo (and its markdown parse) survives unrelated re-renders.
  const mentionNames = useMemo(() => memberBots.map((bot) => bot.name), [memberBots]);

  const handleConfirmDelete = async () => {
    const ok = await confirm({
      title: "删除群聊",
      description: `确定要删除群聊「${room.name}」吗？历史记录将被归档，群聊解散后不可恢复。`,
      confirmLabel: "删除群聊",
      cancelLabel: "取消",
      danger: true,
    });
    if (ok) {
      onDeleteRoom();
    }
  };

  const speakingName = presence.botId
    ? bots.find((b) => b.id === presence.botId)?.name
    : speakingBot?.name;
  const statusText = presenceLabel(presence, speakingName);
  const statusClass = presenceDotClass(presence);
  // Bots already lined up to answer count as activity: between two turns the next one shows the
  // same avatar-and-dots line instead of a queue list (the queue itself is debug-mode detail).
  const nextQueuedBot = room.queue?.[0] ? bots.find((b) => b.id === room.queue?.[0]) : undefined;
  // The approval card at the foot of the stream already says what the room is waiting for.
  const waitingForOwner = approvals.length > 0 || asks.length > 0 || secretRequests.length > 0;
  const presenceShown = showsStatusLine(presence, waitingForOwner);
  const showActivity =
    (displayMode === "bot" || streamingMessageId === null) &&
    (presenceShown || nextQueuedBot !== undefined);
  const activityBot = presence.botId
    ? bots.find((b) => b.id === presence.botId)
    : presenceShown
      ? speakingBot
      : nextQueuedBot ?? speakingBot;
  // One short status word for every busy state (正在输入/思考中/正在回复/tool phrase); never a model call.
  // In a group the line names the bot, as the header does: with several members "正在处理" alone
  // left the owner guessing who is answering.
  const activityLineText = presenceShown ? presenceLabel(presence, activityBot?.name) || null : null;

  // Screen readers hear a finished reply once, never the stream: see LiveReplyRegion.
  const liveAnnouncement = useMemo(
    () =>
      completedReplyAnnouncement(
        messages,
        streamingMessageId,
        (message) =>
          bots.find((bot) => bot.id === message.botId)?.name ??
          senderBotOf(message, bots)?.name ??
          null,
      ),
    [messages, streamingMessageId, bots],
  );
  const lastUserId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "user") return messages[i]!.id;
    }
    return null;
  }, [messages]);

  // Queue names
  const queueNames = useMemo(() => {
    if (!room.queue || room.queue.length === 0) return null;
    return room.queue
      .map((id) => bots.find((b) => b.id === id)?.name || id)
      .join(" → ");
  }, [room.queue, bots]);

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
      {/* Debug mode names who answers next; bot mode shows the activity line in the stream. */}
      {displayMode === "debug" && queueNames && (
        <div className="room-queue-hint" role="status" aria-live="polite">
          <span className="room-queue-label">接下来：</span>
          <span className="room-queue-chain">{queueNames}</span>
        </div>
      )}

      <ChatInput
        botId={room.id}
        isRoom={true}
        roomMembers={memberBots}
        placeholder="发消息"
        botState={presenceToTurnState(turnPresence)}
        enterToSend={enterToSend}
        modelSupportsImages={true}
        editingText={editingText}
        onClearEditingText={() => setEditingText(null)}
        onDraftChange={onDraftChange}
        referenceAttachment={referenceAttachment}
        onReferenceApplied={onReferenceApplied}
        onSend={onSend}
        onAbort={onAbort}
      />
    </div>
    </div>
  );

  const roomMenu = menuPresence.mounted ? (
    <div
      className={cx("chat-pill-menu", menuAnchor === "more" && "is-anchored-right", menuPresence.closing && "is-closing")}
      role="menu"
      aria-label={`群聊 ${room.name} 选项菜单`}
      aria-hidden={menuPresence.closing || undefined}
    >
      <div className="chat-pill-menu-header">
        <RoomAvatar room={room} members={memberBots} size={36} />
        <div className="chat-pill-menu-info">
          <span className="chat-pill-menu-title">{room.name}</span>
          <span className="chat-pill-menu-status">
            <span className={cx("chat-status-dot", statusClass)} aria-hidden="true" />
            {statusText || "空闲"}
          </span>
        </div>
      </div>

      <div className="chat-menu-divider" role="separator" />

      <button
        type="button"
        className="chat-menu-item"
        role="menuitem"
        onClick={() => {
          setMoreMenuOpen(false);
          onEditRoom();
        }}
      >
        <Pencil size={14} aria-hidden="true" />
        <span>编辑群聊</span>
      </button>

      <div className="chat-menu-divider" role="separator" />

      <button
        type="button"
        className="chat-menu-item is-danger"
        role="menuitem"
        onClick={() => {
          setMoreMenuOpen(false);
          handleConfirmDelete();
        }}
      >
        <Trash2 size={14} aria-hidden="true" />
        <span>删除群聊</span>
      </button>
    </div>
  ) : null;

  return (
    <main className="chat-main room-workspace" aria-label="群聊会话区域">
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

        <div className="chat-header-pill-wrapper" ref={moreMenuRef}>
          <button
            type="button"
            className={cx("chat-header-pill", moreMenuOpen && "is-open")}
            onClick={() => {
              setMenuAnchor("pill");
              setMoreMenuOpen(!moreMenuOpen);
            }}
            aria-expanded={moreMenuOpen}
            aria-haspopup="menu"
            aria-label={`群聊 ${room.name} 详情与操作${statusText ? `，${statusText}` : ""}`}
          >
            <RoomAvatar room={room} members={memberBots} size={uiStyle === "classic" ? 32 : 40} />
            <div className="chat-header-info-col">
              <span className="chat-header-pill-name">{room.name}</span>
              <span className="chat-header-subtitle">
                {statusText || `${memberBots.length} 个成员`}
              </span>
            </div>
            <span className={cx("chat-status-dot", statusClass)} aria-hidden="true" title={statusText || "空闲"} />
            {uiStyle === "classic" ? (
              <ChevronRight
                size={13}
                className={cx("chat-pill-chevron", moreMenuOpen && "is-open")}
                aria-hidden="true"
              />
            ) : (
              <ChevronDown
                size={13}
                className={cx("chat-pill-chevron", moreMenuOpen && "is-open")}
                aria-hidden="true"
              />
            )}
          </button>

          {menuAnchor === "pill" && roomMenu}
        </div>

        <div className="chat-floating-actions-right" ref={moreBtnRef}>
          <button
            type="button"
            className="chat-header-more-btn"
            onClick={() => {
              setMenuAnchor("more");
              setMoreMenuOpen(!moreMenuOpen);
            }}
            aria-expanded={moreMenuOpen}
            aria-label={`群聊 ${room.name} 更多操作`}
          >
            <MoreVertical size={20} aria-hidden="true" />
          </button>
          {menuAnchor === "more" && roomMenu}
        </div>
      </div>

      <ConnectionBanner status={connectionStatus} onRetry={onReconnect} />

      {/* The stream is not a live region: a reply is announced once, when it is finished. */}
      <LiveReplyRegion text={liveAnnouncement} />

      <div ref={bodyRef} className={cx("chat-workspace-body", messages.length === 0 ? "is-empty" : "has-messages")}>
        {messages.length === 0 && loading ? (
          <ChatSkeleton />
        ) : messages.length === 0 ? (
          <>
          <div key="empty" className="chat-empty-wrapper">
            <div className="chat-empty-center">
              <div className="room-empty-avatars">
                <RoomAvatar room={room} members={memberBots} size={64} />
              </div>

              <h2 className="chat-empty-greeting">{room.name}</h2>
              <p className="room-empty-desc">
                群内包含 {memberBots.map((b) => b.name).join("、")}。
                不 @ 或 @所有人，大家各回一次；@ 谁，谁回答。
              </p>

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
                {visibleRows.map(({ message: msg, tools: msgTools }, localIdx) => {
                  const idx = startIndex + localIdx;
                  const rowId = messageRowKey(msg);
                  const isStreaming = streamingMessageId === msg.id;

                  // Consecutive messages of the same bot collapse the name
                  let showSenderHeader = false;
                  if (msg.role === "assistant") {
                    if (idx === 0) {
                      showSenderHeader = true;
                    } else {
                      const prevMsg = rows[idx - 1]!.message;
                      if (prevMsg.role !== "assistant" || prevMsg.botId !== msg.botId) {
                        showSenderHeader = true;
                      }
                    }
                  }

                  // The same bot keeps talking: one time/copy row under its last message only.
                  const nextMsg = rows[idx + 1]?.message;
                  const prevMsg = rows[idx - 1]?.message;
                  const continuesBurst =
                    msg.role === "assistant" &&
                    nextMsg?.role === "assistant" &&
                    nextMsg.botId === msg.botId;

                  const isPrevSame =
                    prevMsg?.role === msg.role &&
                    (msg.role !== "assistant" || prevMsg.botId === msg.botId);
                  const isNextSame =
                    nextMsg?.role === msg.role &&
                    (msg.role !== "assistant" || nextMsg.botId === msg.botId);
                  const bubbleGroup: "single" | "first" | "middle" | "last" =
                    isPrevSame && isNextSame ? "middle" : isPrevSame ? "last" : isNextSame ? "first" : "single";

                  const speakingMember = msg.botId
                    ? bots.find((b) => b.id === msg.botId)
                    : null;

                  const withDivider = rowId === unreadDividerRow;
                  const bubble = (
                    <MessageBubble
                      key={rowId}
                      layout="room"
                      group={bubbleGroup}
                      measureRef={withDivider ? undefined : measureRef(rowId)}
                      entering={isEntering(rowId)}
                      message={msg}
                      tools={msgTools}
                      isStreaming={isStreaming}
                      botName={speakingMember?.name || msg.botId}
                      botAvatar={speakingMember?.avatar}
                      mentionNames={mentionNames}
                      senderBot={senderBotOf(msg, bots)}
                      showSenderHeader={showSenderHeader}
                      hideMeta={
                        msg.role === "user"
                          ? shouldHideUserMeta(isNextSame, msg.delivery, nextMsg?.delivery)
                          : continuesBurst
                      }
                      displayMode={displayMode}
                      onReact={onReact}
                      onOpenLightbox={onOpenLightbox}
                      onOpenDocument={onOpenDocument}
                      onEditMessage={(txt) => setEditingText(txt)}
                      onRetryMessage={
                        msg.role === "user"
                          ? () => onSend(msg.text, msg.attachments)
                          : undefined
                      }
                      receipt={
                        presence.kind === "received" && msg.id === lastUserId ? "received" : undefined
                      }
                    />
                  );
                  return withDivider ? (
                    <div key={rowId} ref={measureRef(rowId)} className="unread-anchor-row">
                      <UnreadDivider />
                      {bubble}
                    </div>
                  ) : (
                    bubble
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
                  <AskUserCard key={ask.askId} item={ask} onRespond={onRespondAsk} />
                ))}

                {secretRequests.map((request) => (
                  <SecretRequestCard key={request.secretId} item={request} onRespond={onRespondSecret} />
                ))}

                {/* Same 40px slot as the direct chat: a busy line or the debug typing bubble
                    sits in a fixed row instead of pushing the messages above it. */}
                <div className={showActivity ? "activity-slot is-busy" : "activity-slot"}>
                  {showActivity && (
                    <ActivityLine bot={activityBot} text={activityLineText} runKey={activityBot?.id} activity={presenceToActivity(presence)} />
                  )}
                </div>

              </div>
            </div>

            {dockedBar}
          </>
        )}
      </div>
    </main>
  );
};
