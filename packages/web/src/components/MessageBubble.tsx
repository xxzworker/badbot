import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Attachment, BotView, MessageReaction, ReactionEmoji, ToolCallView } from "@pibot/protocol";
import { REACTION_EMOJIS } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import { Copy, Files, Check, Pencil, RotateCcw, Minimize2, Clock, MoreHorizontal, AlertCircle, CircleStop, TextSelect, Link2 } from "lucide-react";
import { Link, useNavigate } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { isOpenCardTool, isRoutineChange } from "../utils/chatView.js";
import { formatClock, formatTime } from "../utils/format.js";
import { landOwnMessage } from "../utils/sendFlight.js";
import { renderMarkdown, subscribeMarkdownFeatures } from "../utils/markdown.js";
import { highlightMentions } from "../utils/mentions.js";
import { splitBubbles } from "../utils/bubbles.js";
import type { DisplayMode } from "../utils/displayMode.js";
import { ToolCallGroup } from "./ToolCallGroup.js";
import { ToolDeliverable } from "./ToolDeliverable.js";
import { ThinkingStep } from "./ThinkingStep.js";
import { TypingBubble } from "./TypingBubble.js";
import { ToolCard, cardImagesOf } from "./ToolCard.js";
import { MessageAttachments } from "./MessageAttachments.js";
import { MessageReactions } from "./MessageReactions.js";
import { IconButton, cx, useToast } from "../ui/index.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";
import { botMessageDirection, stripBotThreadWrappers } from "../utils/botThread.js";
import { useUiStyle } from "../utils/uiStyle.js";
import { copyText } from "../utils/clipboard.js";
import { clampContextMenuPosition } from "../utils/sidebarContextMenu.js";
import { useLongPress } from "../hooks/useLongPress.js";
import { useMenuFocus } from "../hooks/useMenuFocus.js";

/** Where the message menu was asked to open, and where it ended up after the viewport clamp. */
interface MenuPlacement {
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  /** The bubble it was opened on (its index in a split reply), or null when opened beside them. */
  bubble: number | null;
  /** The link or file it was opened on, for 复制链接. */
  link: string | null;
}

/** Which bubble of a message an event landed in, from the index each bubble carries. */
function bubbleIndexOf(target: EventTarget | null): number | null {
  const bubble = target instanceof Element ? target.closest<HTMLElement>("[data-bubble]") : null;
  if (bubble === null) return null;
  const index = Number(bubble.dataset.bubble);
  return Number.isInteger(index) ? index : null;
}

/** What 复制链接 can take; a skill pill opens a settings page here and means nothing pasted elsewhere. */
const COPYABLE = "a[href]:not(.skill-pill), video[src], audio[src]";

/**
 * The address under a press or right-click, made absolute so it works pasted elsewhere. A press anywhere
 * on a bubble or file card holding a single link takes that link: a finger rarely lands on a short one.
 */
function linkOf(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  let el = target.closest(COPYABLE);
  if (el === null) {
    const inside = target.closest("[data-bubble], .file-card")?.querySelectorAll(COPYABLE);
    if (inside?.length === 1) el = inside[0] ?? null;
  }
  const raw = el?.getAttribute("href") ?? el?.getAttribute("src");
  if (raw == null) return null;
  try {
    const url = new URL(raw, window.location.href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function appendInlineStatusToHtml(html: string, statusHtml: string): string {
  const trimmed = html.trimEnd();
  if (!trimmed) return `<p>${statusHtml}</p>`;
  const pRegex = /<\/p>$/i;
  if (pRegex.test(trimmed)) {
    return trimmed.replace(pRegex, `${statusHtml}</p>`);
  }
  const listRegex = /<\/li>\s*(<\/(?:ul|ol)>)$/i;
  if (listRegex.test(trimmed)) {
    return trimmed.replace(listRegex, `${statusHtml}</li>$1`);
  }
  // A code block (or a table) ends in a wrapper div: the time goes on its own short line under it
  // instead of inside the frame, where it was clipped.
  if (/<\/(div|table|pre)>$/i.test(trimmed)) {
    return `${trimmed}<p class="bubble-time-line">${statusHtml}</p>`;
  }
  const blockRegex = /<\/(li|blockquote)>$/i;
  if (blockRegex.test(trimmed)) {
    return trimmed.replace(blockRegex, `${statusHtml}</$1>`);
  }
  return trimmed + statusHtml;
}

/**
 * The note a finished background job leaves in the chat, or undefined when the message is something
 * the bot said. A job's ending is an event, never a bubble: the job lane's own line (system, or the
 * bot repeating it), and a model that echoed the raw [JOB:done] prompt, both read as one short note.
 */
export function jobNoticeOf(message: Pick<ChatMessage, "role" | "origin" | "text">): string | undefined {
  if (message.role === "user") return undefined;
  const text = message.text.trim();
  const echoed = text.match(/^\[JOB(?::[a-z]+)?\][ \t]*(.+)/);
  if (echoed?.[1] !== undefined) {
    const header = echoed[1].trim();
    const done = header.match(/^(.+?)\s+结束（([^）]*)）$/);
    return done === null ? header : `后台任务「${done[1]}」结束（${done[2]}）`;
  }
  if (!text.startsWith("后台任务「")) return undefined;
  // Without the job origin (history stored before it was kept) only the one-line template counts.
  if (message.origin !== "job" && message.role !== "system" && text.includes("\n")) return undefined;
  // Notices stored before core skipped divider lines can end in ---- or ─── after the colon:
  // that is not something the job said.
  return text.replace(/：[\s\-=_*~#+.·•|:<>\u2500-\u257f\u2010-\u2015]+$/u, "");
}

/** The owner's reaction on a message, from the reactions the server keeps for it. */
export function hasMyReaction(reactions: MessageReaction[] | undefined, emoji: string): boolean {
  return reactions?.some((reaction) => reaction.emoji === emoji && reaction.mine) ?? false;
}

/** The other assistant behind a bot-to-bot message; the server stamps fromBotId live and in history. */
export function senderBotOf(message: ChatMessage, bots: readonly BotView[]): BotView | undefined {
  if (message.fromBotId === undefined) return undefined;
  return bots.find((bot) => bot.id === message.fromBotId);
}

/** A same-origin settings link from chat markdown, as the in-app path to navigate to; null otherwise. */
export function settingsLinkPath(href: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || !url.pathname.startsWith("/settings/")) return null;
  return url.pathname + url.search + url.hash;
}

interface MessageBubbleProps {
  message: ChatMessage;
  tools: ToolCallView[];
  isStreaming: boolean;
  botName?: string | undefined;
  botAvatar?: string | null | undefined;
  /** The other assistant behind an origin "bot" message, resolved by the chat view. */
  senderBot?: BotView | undefined;
  showSenderHeader?: boolean | undefined;
  /** Another assistant message follows in the same burst: its meta row belongs to the last one. */
  hideMeta?: boolean | undefined;
  isLastAssistant?: boolean | undefined;
  onOpenLightbox: (url: string, urls?: string[], attachments?: Attachment[]) => void;
  onOpenDocument?: ((attachment: Attachment) => void) | undefined;
  onEditMessage?: ((text: string) => void) | undefined;
  onRetryMessage?: (() => void) | undefined;
  /** Owner reactions on an assistant message; absent when the view cannot react (e.g. a preview). */
  onReact?: ((messageId: string, emoji: ReactionEmoji) => void) | undefined;
  defaultExpandTools?: boolean | undefined;
  displayMode?: DisplayMode | undefined;
  measureRef?: ((el: HTMLElement | null) => void) | undefined;
  /** arrived since the list last rendered: play the entrance once */
  entering?: boolean | undefined;
  /** true 已收到 from presence, not HTTP ack */
  receipt?: "received" | undefined;
  /**
   * "room": group chat, WeChat-like. The speaker's avatar sits beside the bubbles with the name
   * above them, and the owner's bubble is black. "dm" (default): the 1:1 chat, no side avatar.
   */
  layout?: "room" | "dm" | undefined;
  /** Continuous message bubble grouping per bot-taste rhythm: first, middle, last, single */
  group?: "single" | "first" | "middle" | "last" | undefined;
  /** Room members to light up as `@name` mentions; absent in a direct chat. */
  mentionNames?: readonly string[] | undefined;
  /** Current bot activity label shown beside "排队中" for queued messages. */
  queuedActivityLabel?: string | undefined;
}

const MessageBubbleComponent: React.FC<MessageBubbleProps> = ({
  message,
  tools,
  isStreaming,
  botName,
  botAvatar,
  senderBot,
  showSenderHeader,
  isLastAssistant,
  onOpenLightbox,
  onOpenDocument,
  onEditMessage,
  onRetryMessage,
  onReact,
  defaultExpandTools,
  hideMeta,
  displayMode,
  measureRef,
  entering,
  receipt,
  layout = "dm",
  group,
  mentionNames,
  queuedActivityLabel,
}) => {
  const [markdownVersion, refreshMarkdown] = useState(0);
  useEffect(() => subscribeMarkdownFeatures(() => refreshMarkdown((value) => value + 1)), [refreshMarkdown]);
  const isUser = message.role === "user";
  const isSystem = message.role === "system";
  // The bot whose words these are: the bubble's own avatar falls back to its hashed mascot.
  const speakerAvatar = botAvatarOf({ id: message.fromBotId ?? message.botId, avatar: botAvatar });
  const contentRef = useRef<HTMLDivElement | null>(null);
  const navigate = useNavigate();
  const [copied, setCopied] = useState(false);
  const [uiStyle] = useUiStyle();
  // A direct chat's modern dividers name the day, so its bubbles only tell the clock.
  const bubbleTime = layout === "dm" && uiStyle === "modern" ? formatClock : formatTime;
  const [receivedFaded, setReceivedFaded] = useState(false);

  const handleRootRef = (el: HTMLDivElement | null) => {
    contentRef.current = el;
    measureRef?.(el);
  };

  // The owner's message just sent flies here from the composer (utils/sendFlight.ts).
  useLayoutEffect(() => {
    if (entering === true && isUser && contentRef.current !== null) landOwnMessage(contentRef.current, message.text);
    // Only as the bubble first lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (receipt !== "received") {
      setReceivedFaded(false);
      return;
    }
    setReceivedFaded(false);
    const timer = setTimeout(() => {
      setReceivedFaded(true);
    }, 1000);
    return () => clearTimeout(timer);
  }, [receipt]);

  const isDebug = displayMode === "debug";
  const isRoom = layout === "room";
  // Debug keeps its structured header; the chat-style side avatar is for reading, not inspecting.
  const roomAside = isRoom && !isDebug && !isUser;

  const { activityTools, deliverableTools, cardTools, allExecutionTools, routineTools } = useMemo(() => {
    const activity: ToolCallView[] = [];
    const deliverable: ToolCallView[] = [];
    const card: ToolCallView[] = [];
    const routine: ToolCallView[] = [];

    for (const tool of tools) {
      if (isRoutineChange(tool)) {
        routine.push(tool);
        // Debug still lists it among the steps; the chat view shows only the result line.
        if (!isDebug) continue;
      }
      if (tool.class === "card") {
        // An open question or key request is its own card at the foot of the stream.
        if (isOpenCardTool(tool)) continue;
        card.push(tool);
      } else if (tool.class === "deliverable") {
        deliverable.push(tool);
      } else if (tool.class === "activity") {
        activity.push(tool);
      }
    }

    const allExec = [...activity, ...deliverable].sort((a, b) => a.startedAt - b.startedAt);

    return {
      activityTools: activity,
      deliverableTools: deliverable,
      cardTools: card,
      allExecutionTools: allExec,
      routineTools: routine,
    };
  }, [tools, isDebug]);

  // generate_image cards show their own pictures, so the attachment strip leaves those out
  const cardImages = useMemo(() => cardImagesOf(cardTools, message.attachments), [cardTools, message.attachments]);
  const cardImageUrls = useMemo(() => [...cardImages.values()].flat().map((image) => image.url), [cardImages]);
  // The lightbox flips through every picture of the reply, in the order they show, not one card's.
  const replyImages = useMemo(() => {
    const cards = [...cardImages.values()].flat();
    const rest = (message.attachments ?? []).filter((image) => image.kind === "image" && !cardImageUrls.includes(image.url));
    return [...cards, ...rest];
  }, [cardImages, cardImageUrls, message.attachments]);
  const openReplyImage = useCallback(
    (url: string) => onOpenLightbox(url, replyImages.map((image) => image.url), replyImages),
    [onOpenLightbox, replyImages]
  );

  // Debug mode keeps a reply as one block; the bot-mode bubble split would only fragment it.
  const textChunks = useMemo(
    () => (isDebug ? (message.text.trim() === "" ? [] : [message.text]) : splitBubbles(message.text)),
    [message.text, isDebug]
  );
  const chunkHtml = useMemo(
    () => textChunks.map((chunk) => highlightMentions(renderMarkdown(chunk), mentionNames ?? [])),
    [textChunks, mentionNames, markdownVersion]
  );
  // The owner's bubble re-rendered (marked + DOMPurify) on every parent update it took part in.
  const userHtml = useMemo(
    () => (isUser ? highlightMentions(renderMarkdown(message.text), mentionNames ?? []) : ""),
    [isUser, message.text, mentionNames, markdownVersion]
  );
  const userBubbleHtml = useMemo(() => {
    if (!isUser) return "";
    if (uiStyle === "classic") {
      return userHtml;
    }
    const deliveryIcon =
      message.delivery === "sending"
        ? `<span class="bubble-status-sending" aria-label="发送中">⏱</span>`
        : message.delivery === "failed"
          ? `<button type="button" class="retry-inline-btn" data-action="retry" aria-label="重试">!</button>`
          : message.delivery === "queued"
            ? // Like Telegram's one tick: it waits in the busy bot's inbox, not yet handed over.
              `<span class="bubble-status-checks" aria-label="排队中">✓</span>`
            : // Delivered is the normal case: a standing ✓✓ under every own message said nothing.
              "";
    const timeStr = bubbleTime(message.createdAt);
    const statusHtml = `<span class="bubble-inline-status"><span class="bubble-time">${timeStr}</span>${deliveryIcon}</span>`;
    return appendInlineStatusToHtml(userHtml, statusHtml);
  }, [isUser, userHtml, uiStyle, message.delivery, message.createdAt, bubbleTime]);

  const hasText = chunkHtml.length > 0;

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const handleClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // Settings links the bot writes open in place through the client router, not a page reload.
      const link = target.closest("a");
      if (link) {
        const path = settingsLinkPath(link.getAttribute("href") ?? "", window.location.origin);
        const plain = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
        if (path !== null && plain) {
          e.preventDefault();
          navigate(path);
        }
        return;
      }
      const expandBtn = target.closest(".code-expand-btn") as HTMLElement | null;
      if (expandBtn) {
        const block = expandBtn.closest(".code-block");
        const open = block?.classList.toggle("is-open") ?? false;
        expandBtn.setAttribute("aria-expanded", String(open));
        expandBtn.textContent = open ? "收起" : expandBtn.dataset.label ?? "展开";
        return;
      }
      const copyBtn = target.closest(".code-copy-btn") as HTMLElement | null;
      if (copyBtn) {
        const rawCode = copyBtn.getAttribute("data-code");
        if (rawCode) {
          const code = decodeURIComponent(rawCode);
          void copyText(code).then((copied) => {
            if (!copied) return;
            const labelEl = copyBtn.querySelector(".code-btn-text") || copyBtn;
            labelEl.textContent = "已复制";
            copyBtn.classList.add("is-copied");
            setTimeout(() => {
              labelEl.textContent = "复制";
              copyBtn.classList.remove("is-copied");
            }, 2000);
          });
        }
        return;
      }

      const downloadBtn = target.closest(".code-download-btn") as HTMLElement | null;
      if (downloadBtn) {
        const rawCode = downloadBtn.getAttribute("data-code");
        const filename = downloadBtn.getAttribute("data-filename") || "snippet.txt";
        if (rawCode) {
          const code = decodeURIComponent(rawCode);
          const blob = new Blob([code], { type: "text/plain;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        }
      }
    };

    el.addEventListener("click", handleClick);
    return () => el.removeEventListener("click", handleClick);
  }, [chunkHtml, message.text, navigate]);

  const handleCopyMessage = () => {
    if (!message.text) return;
    void copyText(message.text).then((copied) => {
      if (!copied) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  // Each bubble of a split reply copies its own text, so it tracks its own 已复制 tick.
  const [copiedChunk, setCopiedChunk] = useState<number | null>(null);
  const copyChunk = (text: string, idx: number) => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedChunk(idx);
      setTimeout(() => setCopiedChunk((current) => (current === idx ? null : current)), 2000);
    });
  };

  // The menu opens at the pointer (or at the dot that toggled it) in a body portal: the transcript
  // scrolls inside a transformed container, which would both clip and drag an absolutely
  // positioned menu, and a menu hanging off the bubble's right edge ignored where the pointer was.
  const [menu, setMenu] = useState<MenuPlacement | null>(null);
  const menuHostRef = useRef<HTMLElement | null>(null);

  const closeMenu = useCallback(() => {
    setMenu(null);
    // Escape and a click outside hand the keyboard back to whatever opened the menu.
    const host = menuHostRef.current;
    if (host !== null && host.isConnected) host.focus({ preventScroll: true });
  }, []);

  const openMenuAt = useCallback(
    (host: HTMLElement | null, x: number, y: number, bubble: number | null, link: string | null) => {
      menuHostRef.current = host;
      setMenu({ anchorX: x, anchorY: y, x, y, bubble, link });
    },
    []
  );
  const toast = useToast();

  // Same roving focus as the sidebar row menu: the first item takes the focus on open, the arrow
  // keys walk the items, Escape closes and the trigger gets the keyboard back (closeMenu).
  const menuFocus = useMenuFocus(menu !== null, closeMenu);

  // A finger has no pointer coordinate to anchor to, so the pressed bubble's centre is the anchor.
  // Touch screens have no hover, and the browser's own long-press menu is off: the press is how a
  // phone opens the same menu a desktop gets from a right-click or from the dot.
  const longPressHandlers = useLongPress({
    onLongPress: (target) => {
      if (uiStyle === "classic") return;
      const pressed = target instanceof Element ? target : null;
      const rect = pressed?.getBoundingClientRect();
      if (!rect) return;
      openMenuAt(
        null,
        Math.round(rect.left + rect.width / 2),
        Math.round(rect.top + rect.height / 2),
        bubbleIndexOf(pressed),
        linkOf(pressed)
      );
    },
  });

  // A tall menu is capped by CSS; the measured size decides where the clamp puts it, before paint.
  useLayoutEffect(() => {
    if (menu === null || menuFocus.menuRef.current === null) return;
    const rect = menuFocus.menuRef.current.getBoundingClientRect();
    const position = clampContextMenuPosition({
      x: menu.anchorX,
      y: menu.anchorY,
      menuWidth: rect.width,
      menuHeight: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    if (position.x !== menu.x || position.y !== menu.y) {
      setMenu({ ...menu, x: position.x, y: position.y });
    }
  }, [menu, menuFocus.menuRef]);

  // 选择文本 (touch screens, where bubbles are not selectable): the one bubble becomes selectable and
  // its text is selected, so the system handles can narrow it; once the selection is gone, it is
  // a bubble again whose long press opens the menu.
  const [selecting, setSelecting] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (selecting === null) return;
    const body = contentRef.current?.querySelector(`[data-bubble="${selecting}"] .markdown-body`);
    const selection = window.getSelection();
    if (!body || !selection) {
      setSelecting(null);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(body);
    // The time stamped into the text is not part of what was said.
    const stamp = body.querySelector(".assistant-bubble-inline-time, .bubble-inline-status");
    if (stamp !== null) range.setEndBefore(stamp);
    selection.removeAllRanges();
    selection.addRange(range);
    const handleSelectionChange = () => {
      const current = window.getSelection();
      if (current === null || current.isCollapsed || !body.contains(current.anchorNode)) setSelecting(null);
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => document.removeEventListener("selectionchange", handleSelectionChange);
  }, [selecting]);

  useEffect(() => {
    if (menu === null) return;
    const handlePointerDown = (e: PointerEvent) => {
      const root = menuFocus.menuRef.current;
      if (root !== null && !root.contains(e.target as Node)) closeMenu();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [closeMenu, menu, menuFocus.menuRef]);

  const jobNotice = jobNoticeOf(message);
  if (jobNotice !== undefined) {
    return (
      <div className="turn-closing-row is-job" id={`msg-${message.id}`} role="note">
        <span className="turn-closing-text" title={jobNotice}>{jobNotice}</span>
      </div>
    );
  }

  if (isSystem) {
    if (message.text.startsWith("收到外部事件")) {
      return (
        <div className="event-notice-row" id={`msg-${message.id}`} role="note">
          <span className="event-notice-text">{message.text}</span>
        </div>
      );
    }
    if (message.text.startsWith("计划")) {
      return (
        <div className={cx("plan-note-row", entering && "is-entering")} id={`msg-${message.id}`} role="note">
          <span className="plan-note-text">{message.text}</span>
        </div>
      );
    }
    if (message.text.startsWith("主模型")) {
      return (
        <div className="model-fallback-row" id={`msg-${message.id}`} role="note">
          <span className="model-fallback-text">{message.text}</span>
        </div>
      );
    }
    // Only a context compaction draws the divider; every other system line (已停止, why a send
    // failed, the relay cap) is a plain note.
    if (message.text.startsWith("上下文已压缩") || message.text.startsWith("以上内容已压缩")) {
      return (
        <div className="compact-divider-row" id={`msg-${message.id}`} role="separator">
          <span className="compact-divider-line" />
          <span className="compact-divider-badge">
            <Minimize2 size={12} className="compact-icon" aria-hidden="true" />
            <span>{message.text}</span>
          </span>
          <span className="compact-divider-line" />
        </div>
      );
    }
    // Every other system line is a quiet note (已停止, why a send failed, the relay cap). A failure
    // says so in the danger colour with a mark, so it is not read as one more "已停止" line.
    const failed = message.text.startsWith("出错了");
    const stopped = !failed && message.text.startsWith("已停止");
    return (
      <div
        className={cx("turn-closing-row", failed && "is-error", stopped && "is-stopped")}
        id={`msg-${message.id}`}
        role="note"
      >
        {failed && <AlertCircle size={13} className="turn-closing-icon" aria-hidden="true" />}
        {stopped && <CircleStop size={13} className="turn-closing-icon" aria-hidden="true" />}
        <span className="turn-closing-text">{message.text}</span>
      </div>
    );
  }

  if (botMessageDirection(message) === "ask-out") {
    // Our own ask: reads as "me → the other assistant", never as that assistant speaking.
    const peerName = senderBot?.name ?? message.fromBotId ?? "其他助手";
    return (
      <div className="bot-cross-row is-ask-out" id={`msg-${message.id}`}>
        <span className="bot-cross-avatar">
          <BotAvatar avatar={botAvatarOf({ id: message.botId, avatar: botAvatar })} />
        </span>
        <div className="bot-cross-main">
          <span className="bot-cross-label">问 {peerName}</span>
          <span className="bot-cross-text">{stripBotThreadWrappers(message.text)}</span>
        </div>
      </div>
    );
  }

  if (message.origin === "bot" && message.fromBotId !== undefined) {
    const senderName = senderBot?.name ?? message.fromBotId;
    const label = isUser ? `来自 ${senderName}` : `${senderName} 回复`;
    return (
      <div
        className={cx("bot-cross-row", isUser ? "is-incoming" : "is-reply")}
        id={`msg-${message.id}`}
      >
        <span className="bot-cross-avatar">
          <BotAvatar avatar={botAvatarOf(senderBot)} />
        </span>
        <div className="bot-cross-main">
          <span className="bot-cross-label">{label}</span>
          <span className="bot-cross-text">
            {stripBotThreadWrappers(message.text)}
          </span>
        </div>
      </div>
    );
  }

  if (!isSystem && message.role === "assistant" && message.text.startsWith("这次步骤用完了")) {
    return (
      <div className="turn-closing-row" id={`msg-${message.id}`} role="note">
        <span className="turn-closing-text">{message.text}</span>
      </div>
    );
  }

  const renderContextMenu = () => {
    if (menu === null) return null;
    const { bubble, link } = menu;
    // A split reply copies the bubble it was opened on; 复制全部 still takes the whole reply.
    const bubbleText = bubble === null || isUser ? message.text : (textChunks[bubble] ?? message.text);
    const splitReply = !isUser && bubble !== null && textChunks.length > 1;
    // Same query that makes bubbles unselectable in chat.css; a mouse selects by dragging.
    const touchScreen = typeof window.matchMedia === "function" && window.matchMedia("(hover: none)").matches;
    return createPortal(
      <div
        className="bubble-context-menu"
        ref={menuFocus.menuRef}
        role="menu"
        aria-label="消息操作"
        onKeyDown={menuFocus.onKeyDown}
        onFocus={menuFocus.onFocus}
        style={{ left: menu.x, top: menu.y }}
      >
        {onReact !== undefined && (
          <div className="bubble-context-reactions" role="group" aria-label="表情回应">
            {REACTION_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                role="menuitem"
                className={cx("bubble-context-reaction", hasMyReaction(message.reactions, emoji) && "is-mine")}
                aria-label={`回应 ${emoji}`}
                aria-pressed={hasMyReaction(message.reactions, emoji)}
                onClick={() => {
                  onReact(message.id, emoji);
                  setMenu(null);
                }}
              >
                {emoji}
              </button>
            ))}
          </div>
        )}
        {link !== null && (
          <button
            type="button"
            className="bubble-context-item"
            role="menuitem"
            onClick={() => {
              void copyText(link).then((ok) => {
                if (ok) toast.success("已复制链接", { durationMs: 1500 });
                else toast.error("复制失败");
              });
              setMenu(null);
            }}
          >
            <Link2 size={14} aria-hidden="true" />
            <span>复制链接</span>
          </button>
        )}
        {/* A message of only files has no text to copy or edit; its menu still copies the file's link. */}
        {bubbleText.trim() !== "" && (
          <button
            type="button"
            className="bubble-context-item"
            role="menuitem"
            onClick={() => {
              if (bubble === null) handleCopyMessage();
              else copyChunk(bubbleText, bubble);
              setMenu(null);
            }}
          >
            <Copy size={14} aria-hidden="true" />
            <span>复制文本</span>
          </button>
        )}
        {splitReply && (
          <button
            type="button"
            className="bubble-context-item"
            role="menuitem"
            onClick={() => {
              handleCopyMessage();
              setMenu(null);
            }}
          >
            <Files size={14} aria-hidden="true" />
            <span>复制全部</span>
          </button>
        )}
        {touchScreen && bubble !== null && bubbleText.trim() !== "" && (
          <button
            type="button"
            className="bubble-context-item"
            role="menuitem"
            onClick={() => {
              setSelecting(bubble);
              setMenu(null);
            }}
          >
            <TextSelect size={14} aria-hidden="true" />
            <span>选择文本</span>
          </button>
        )}
        {isUser && onEditMessage && message.text.trim() !== "" && (
          <button
            type="button"
            className="bubble-context-item"
            role="menuitem"
            onClick={() => {
              onEditMessage(message.text);
              setMenu(null);
            }}
          >
            <Pencil size={14} aria-hidden="true" />
            <span>编辑消息</span>
          </button>
        )}
        {((!isUser && onRetryMessage) || (isUser && message.delivery === "failed" && onRetryMessage)) && (
          <button
            type="button"
            className="bubble-context-item"
            role="menuitem"
            onClick={() => {
              onRetryMessage?.();
              setMenu(null);
            }}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>重试</span>
          </button>
        )}
      </div>,
      document.body,
    );
  };

  // Modern rooms write the speaker's name inside the first bubble, as Telegram groups do: the avatar
  // sits at the run's foot by the tail, so a name above the bubbles would float apart from it.
  // A reply with no text bubble keeps the name above.
  // Modern bubbles carry no meta row, so hover shows copy and the menu beside the bubble's foot:
  // outside it, where they cannot cover the text, and on every bubble, not just the last one.
  const renderBubbleActions = (text: string, idx: number) => (
    <div className="bubble-hover-actions">
      <button
        type="button"
        className="bubble-hover-btn bubble-copy-trigger"
        onClick={(e) => {
          e.stopPropagation();
          copyChunk(text, idx);
        }}
        aria-label={copiedChunk === idx ? "已复制" : "复制"}
        title={copiedChunk === idx ? "已复制" : "复制"}
      >
        {copiedChunk === idx ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className="bubble-hover-btn bubble-menu-trigger"
        onClick={(e) => {
          e.stopPropagation();
          if (menu !== null) {
            closeMenu();
            return;
          }
          const rect = e.currentTarget.getBoundingClientRect();
          openMenuAt(e.currentTarget, Math.round(rect.left), Math.round(rect.bottom + 4), idx, linkOf(e.currentTarget));
        }}
        aria-label="消息选项"
        title="消息选项"
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
    </div>
  );

  const nameInBubble = roomAside && showSenderHeader && uiStyle !== "classic" && chunkHtml.length > 0;
  const senderLabel = botName || "助手";

  const assistantBody = isUser ? null : (
        <div className={cx("assistant-message-container", isDebug && "is-debug", roomAside && "is-room", isStreaming && "is-streaming")}>
          {roomAside && showSenderHeader && !nameInBubble && (
            <div className="room-sender-name" aria-label={`发言助手: ${senderLabel}`}>
              {senderLabel}
            </div>
          )}
          {!roomAside && showSenderHeader && (
            <div
              className={cx("assistant-sender-header", isDebug && "is-debug")}
              aria-label={`发言助手: ${botName || "助手"}`}
            >
              <span className="assistant-sender-avatar">
                <BotAvatar avatar={speakerAvatar} gazeScope=".assistant-sender-header" />
              </span>
              <div className="assistant-sender-info">
                <span className="assistant-sender-name">{botName || "助手"}</span>
                {isDebug && <span className="assistant-debug-pill">调试</span>}
              </div>
              {isDebug && (
                <div className="assistant-debug-meta">
                  {isStreaming && (
                    <span className="assistant-debug-status is-running">
                      <span className="assistant-debug-pulse" />
                      运行中
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {isDebug && message.thinking && (
            <ThinkingStep
              text={message.thinking}
              isThinking={isStreaming && !hasText && tools.length === 0}
            />
          )}

          {chunkHtml.map((html, idx) => {
            // Every bubble carries its time, as in Telegram: a long reply split into several
            // bubbles no longer leaves the first ones unmarked.
            const finalChunkHtml =
              uiStyle !== "classic"
                ? appendInlineStatusToHtml(
                    html,
                    `<span class="assistant-bubble-inline-time">${bubbleTime(message.createdAt)}</span>`
                  )
                : html;
            return (
              <div
                className={cx("assistant-bubble", isDebug && "is-debug", selecting === idx && "is-selecting")}
                data-bubble={idx}
                key={idx}
              >
                {nameInBubble && idx === 0 && (
                  <div className="room-sender-name is-in-bubble" aria-label={`发言助手: ${senderLabel}`}>
                    {senderLabel}
                  </div>
                )}
                <div
                  className="markdown-body"
                  dangerouslySetInnerHTML={{ __html: finalChunkHtml }}
                />
                {uiStyle === "classic" && (
                  <span className="assistant-bubble-inline-time">{bubbleTime(message.createdAt)}</span>
                )}
                {uiStyle !== "classic" && renderBubbleActions(textChunks[idx] ?? "", idx)}
              </div>
            );
          })}

          {/* The model writes its text before the tool calls it makes, so the steps follow the text. */}
          {isDebug && allExecutionTools.length > 0 && (
            <ToolCallGroup
              tools={allExecutionTools}
              defaultExpanded={defaultExpandTools ?? true}
              isStreaming={isStreaming && allExecutionTools.some((t) => t.status === "running")}
              isDebug={true}
            />
          )}

          {/* The thinking row already says 正在思考…; a typing bubble under it said it twice. */}
          {!isDebug && isStreaming && !hasText && tools.length === 0 && <TypingBubble />}

          {!isDebug && deliverableTools.length > 0 && (
            <ToolDeliverable tools={deliverableTools} />
          )}

          {!isDebug && activityTools.length > 0 && (
            <ToolCallGroup
              tools={activityTools}
              defaultExpanded={defaultExpandTools}
              isStreaming={isStreaming && activityTools.some((t) => t.status === "running")}
              isDebug={false}
            />
          )}

          {routineTools.map((t) => (
            <Link key={t.id} to={`${ROUTES.settings.bot(t.botId)}#wakeups`} className="routine-note">
              <Clock size={13} aria-hidden="true" />
              <span className="routine-note-text">{t.summary}</span>
              <span className="routine-note-link">查看</span>
            </Link>
          ))}

          {cardTools.map((t) => (
            <ToolCard
              key={t.id}
              tool={t}
              attachments={cardImages.get(t.id)}
              onOpenLightbox={openReplyImage}
            />
          ))}

          {message.attachments && message.attachments.length > 0 && (
            <MessageAttachments
              attachments={message.attachments}
              onOpenLightbox={openReplyImage}
              onOpenDocument={onOpenDocument}
              hiddenImageUrls={cardImageUrls}
            />
          )}

          {/* A reasoning-only or tool-only turn has no bubble to stamp, so no time row either. */}
          {!isStreaming && !hideMeta && (hasText || (message.attachments?.length ?? 0) > 0) && (
            <div className="assistant-message-meta">
              <span className="message-time">{formatTime(message.createdAt)}</span>
              <div className="message-actions">
                {/* Copy acts on the reply text, so it only makes sense under a real bubble. On a
                    reasoning-only or tool-only turn it copied an empty string. */}
                {(hasText || (message.attachments?.length ?? 0) > 0) && (
                  <IconButton
                    icon={copied ? Check : Copy}
                    label={copied ? "已复制" : "复制"}
                    size="sm"
                    variant="ghost"
                    onClick={handleCopyMessage}
                  />
                )}
                {isLastAssistant && onRetryMessage && (
                  <IconButton
                    icon={RotateCcw}
                    label="重试"
                    size="sm"
                    variant="ghost"
                    onClick={onRetryMessage}
                  />
                )}
              </div>
            </div>
          )}

          {/* The owner's reaction lands here as a chip: the menu emoji above sends it, the server
              broadcasts the new set, and this row is the visible result (and the undo). */}
          {!isStreaming && onReact !== undefined && (message.reactions?.length ?? 0) > 0 && (
            <MessageReactions
              messageId={message.id}
              reactions={message.reactions}
              onReact={onReact}
              picker={false}
            />
          )}
        </div>
  );

  return (
    <div
      ref={handleRootRef}
      className={cx(
        "message-row",
        isUser ? "is-user" : "is-assistant",
        !isUser && isDebug && "is-debug",
        isRoom && "is-room",
        roomAside && !showSenderHeader && "is-grouped",
        !isUser && hideMeta && "is-burst-continue",
        entering && "is-entering",
        group && group !== "single" && `is-group-${group}`,
      )}
      id={`msg-${message.id}`}
      {...longPressHandlers}
      onContextMenu={(e) => {
        if (uiStyle === "classic") return;
        // A bubble being selected (选择文本) keeps the system's own press menu.
        if (e.target instanceof Element && e.target.closest(".is-selecting") !== null) return;
        e.preventDefault();
        // Hand the keyboard back to whatever had it before the menu opened, not to the row.
        const restoreTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        openMenuAt(restoreTo, e.clientX, e.clientY, bubbleIndexOf(e.target), linkOf(e.target));
      }}
    >
      {isUser ? (
        <div className="user-message-container">
          {(message.text.trim() !== "" || (message.attachments?.length ?? 0) === 0) && (
            <div
              className={cx("user-bubble", selecting === 0 && "is-selecting")}
              data-bubble={0}
              onClick={(e) => {
                const target = e.target as HTMLElement;
                if (target.closest('[data-action="retry"]') && onRetryMessage) {
                  onRetryMessage();
                }
              }}
            >
              <div
                className="user-bubble-text markdown-body"
                dangerouslySetInnerHTML={{ __html: userBubbleHtml }}
              />
              {uiStyle === "classic" && (
                <span className="bubble-inline-status">
                  <span className="bubble-time">{formatTime(message.createdAt)}</span>
                  {message.delivery === "sending" ? (
                    <span className="bubble-status-sending" aria-label="发送中">⏱</span>
                  ) : message.delivery === "failed" ? (
                    <button type="button" className="retry-inline-btn" onClick={onRetryMessage} aria-label="重试">!</button>
                  ) : message.delivery === "queued" ? (
                    <span className="bubble-status-checks" aria-label="排队中">✓</span>
                  ) : null}
                </span>
              )}
              {uiStyle !== "classic" && renderBubbleActions(message.text, 0)}
            </div>
          )}
          {message.attachments && message.attachments.length > 0 && (
            <MessageAttachments
              attachments={message.attachments}
              onOpenLightbox={onOpenLightbox}
              onOpenDocument={onOpenDocument}
            />
          )}

          {/* A bot that answered with an emoji instead of a reply. */}
          {(message.reactions?.length ?? 0) > 0 && onReact !== undefined && (
            <MessageReactions messageId={message.id} reactions={message.reactions} onReact={onReact} picker={false} />
          )}

          {!(hideMeta && message.delivery !== "failed" && message.delivery !== "sending" && receipt !== "received") && (
            <div className="user-message-meta">
              <span className="message-time">{formatTime(message.createdAt)}</span>
              {message.delivery === "sending" && (
                <span className="delivery-tag is-sending">发送中…</span>
              )}
              {message.delivery === "queued" && (
                <span className="delivery-tag is-queued">
                  排队中{queuedActivityLabel ? ` · ${queuedActivityLabel}` : ""}
                </span>
              )}
              {receipt === "received" &&
                !receivedFaded &&
                message.delivery !== "sending" &&
                message.delivery !== "queued" &&
                message.delivery !== "failed" && (
                <span className="delivery-tag is-received">已收到</span>
              )}
              {message.delivery === "failed" && (
                <span className="delivery-tag is-failed">
                  发送失败 ·{" "}
                  <button
                    type="button"
                    className="retry-inline-btn"
                    onClick={onRetryMessage}
                    aria-label="重试发送消息"
                  >
                    重试
                  </button>
                </span>
              )}
              <div className="message-actions">
                {onEditMessage && (
                  <IconButton
                    icon={Pencil}
                    label="编辑文本"
                    size="sm"
                    variant="ghost"
                    onClick={() => onEditMessage(message.text)}
                  />
                )}
                <IconButton
                  icon={copied ? Check : Copy}
                  label={copied ? "已复制" : "复制"}
                  size="sm"
                  variant="ghost"
                  onClick={handleCopyMessage}
                />
              </div>
            </div>
          )}
        </div>
      ) : (
        roomAside ? (
          // Classic heads a run with the avatar, as WeChat does; modern puts it at the run's foot,
          // beside the last bubble's tail, as Telegram does.
          <div className="room-assistant-row">
            <span className="room-sender-avatar" aria-hidden="true">
              {(uiStyle === "classic" ? showSenderHeader : group === undefined || group === "single" || group === "last") && (
                <BotAvatar avatar={speakerAvatar} gazeScope=".room-assistant-row" />
              )}
            </span>
            {assistantBody}
          </div>
        ) : (
          assistantBody
        )
      )}
      {/* A portal, so it lives here once: a message of only files has no bubble to hang it on. */}
      {uiStyle !== "classic" && renderContextMenu()}
    </div>
  );
};

function areMessagePropsEqual(
  prev: Readonly<MessageBubbleProps>,
  next: Readonly<MessageBubbleProps>
): boolean {
  if (prev.message.id !== next.message.id) return false;
  if (prev.message.text !== next.message.text) return false;
  if (prev.message.thinking !== next.message.thinking) return false;
  if (prev.isStreaming !== next.isStreaming) return false;
  if (prev.receipt !== next.receipt) return false;
  if (prev.message.delivery !== next.message.delivery) return false;
  if (prev.queuedActivityLabel !== next.queuedActivityLabel) return false;
  if (prev.isLastAssistant !== next.isLastAssistant) return false;
  if (prev.botName !== next.botName) return false;
  if (prev.botAvatar !== next.botAvatar) return false;
  if (prev.mentionNames !== next.mentionNames) return false;
  if (prev.senderBot?.id !== next.senderBot?.id) return false;
  if (prev.senderBot?.name !== next.senderBot?.name) return false;
  if (prev.senderBot?.avatar !== next.senderBot?.avatar) return false;
  if (prev.showSenderHeader !== next.showSenderHeader) return false;
  if (prev.defaultExpandTools !== next.defaultExpandTools) return false;
  if (prev.hideMeta !== next.hideMeta) return false;
  if (prev.displayMode !== next.displayMode) return false;
  if (prev.measureRef !== next.measureRef) return false;
  if (prev.entering !== next.entering) return false;
  if (prev.group !== next.group) return false;
  if (prev.onReact !== next.onReact) return false;
  if (prev.layout !== next.layout) return false;

  const prevAtt = prev.message.attachments;
  const nextAtt = next.message.attachments;
  if (prevAtt !== nextAtt) {
    if (!prevAtt || !nextAtt) return false;
    if (prevAtt.length !== nextAtt.length) return false;
    for (let i = 0; i < prevAtt.length; i++) {
      if (prevAtt[i]?.url !== nextAtt[i]?.url || prevAtt[i]?.name !== nextAtt[i]?.name) {
        return false;
      }
    }
  }

  const prevReactions = prev.message.reactions;
  const nextReactions = next.message.reactions;
  if (prevReactions !== nextReactions) {
    if (!prevReactions || !nextReactions) return false;
    if (prevReactions.length !== nextReactions.length) return false;
    for (let i = 0; i < prevReactions.length; i++) {
      const p = prevReactions[i]!;
      const n = nextReactions[i]!;
      if (p.emoji !== n.emoji || p.count !== n.count || p.mine !== n.mine) return false;
    }
  }

  if (prev.tools !== next.tools) {
    if (prev.tools.length !== next.tools.length) return false;
    for (let i = 0; i < prev.tools.length; i++) {
      const p = prev.tools[i]!;
      const n = next.tools[i]!;
      if (
        p.id !== n.id ||
        p.status !== n.status ||
        p.summary !== n.summary ||
        p.output !== n.output
      ) {
        return false;
      }
    }
  }

  return true;
}

export const MessageBubble = React.memo(MessageBubbleComponent, areMessagePropsEqual);
