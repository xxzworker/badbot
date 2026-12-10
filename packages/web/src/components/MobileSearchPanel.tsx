import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotId, BotView, RoomView, SearchHit } from "@pibot/protocol";
import { Archive, ArrowLeft, Search, X } from "lucide-react";
import { formatListTime, formatTime } from "../utils/format.js";
import { useInertSiblings } from "../hooks/useInertSiblings.js";
import { useSearchHits } from "../hooks/useSearchHits.js";
import { useRecentSearchTargets } from "../hooks/useRecentSearches.js";
import { cx } from "../ui/index.js";
import { BotPeerAvatar, RoomAvatar, roomMembers } from "./RoomAvatar.js";
import { renderHighlightedSnippet, renderHighlightedText } from "./searchHighlight.js";

type ConversationMatch =
  | { kind: "bot"; bot: BotView }
  | { kind: "room"; room: RoomView; members: BotView[] };

interface MobileSearchPanelProps {
  bots: BotView[];
  rooms: RoomView[];
  /** True for the one transition frame after closing, so the panel can fade out instead of vanishing. */
  leaving: boolean;
  onClose: () => void;
  onJump: (botId: BotId, messageId?: string, roomId?: string, createdAt?: number) => void;
}

const AVATAR_SIZE = 54;

function matchTime(match: ConversationMatch): number {
  return match.kind === "bot" ? (match.bot.lastMessageAt ?? 0) : (match.room.lastMessageAt ?? 0);
}

function matchKey(match: ConversationMatch): string {
  return match.kind === "bot" ? `bot:${match.bot.id}` : `room:${match.room.id}`;
}

function matchName(match: ConversationMatch): string {
  return match.kind === "bot" ? match.bot.name : match.room.name;
}

/** One conversation, drawn with the chat list's own row so a result looks like what it opens. */
const ConversationRow: React.FC<{
  match: ConversationMatch;
  query: string;
  onOpen: (match: ConversationMatch) => void;
}> = ({ match, query, onOpen }) => {
  const name = matchName(match);
  const time = matchTime(match);
  return (
    <button
      type="button"
      className="rail-bot-row rail-search-row"
      onClick={() => onOpen(match)}
      aria-label={`打开对话 ${name}`}
    >
      <span className="rail-slot-avatar">
        <span className="rail-bot-avatar-wrap">
          {match.kind === "bot" ? (
            <BotPeerAvatar
              id={match.bot.id}
              name={match.bot.name}
              avatar={match.bot.avatar}
              size={AVATAR_SIZE}
            />
          ) : (
            <RoomAvatar room={match.room} members={match.members} size={AVATAR_SIZE} />
          )}
        </span>
      </span>
      <span className="rail-bot-info">
        <span className="rail-bot-name-row">
          <span className="rail-bot-name">{renderHighlightedText(name, query)}</span>
          <span className="rail-bot-meta-right">
            {time > 0 && <span className="rail-bot-time">{formatListTime(time)}</span>}
          </span>
        </span>
        <span className="rail-bot-preview-row">
          <span className="rail-bot-preview">{match.kind === "bot" ? "助手" : "群聊"}</span>
        </span>
      </span>
    </button>
  );
};

/**
 * Telegram Web's phone search, as a panel over the chat list: the header row becomes a back arrow
 * and the focused field, the result list takes the column's place, and nothing floats over the page.
 * It shares hooks/useSearchHits.ts with the ⌘K palette, so both shells search the same index.
 */
export const MobileSearchPanel: React.FC<MobileSearchPanelProps> = ({
  bots,
  rooms,
  leaving,
  onClose,
  onJump,
}) => {
  const [query, setQuery] = useState("");
  const [archivedPreview, setArchivedPreview] = useState<SearchHit | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { loading, failed, result } = useSearchHits(query, true, bots, rooms);
  const { recent, remember, clear } = useRecentSearchTargets();

  // The panel covers the list page: its siblings (header, list, footer) leave the tab order and the
  // hit test, exactly like the palette does with the page behind it.
  useInertSiblings(panelRef, true);

  // Focus synchronously with the tap that opened the panel: iOS only raises the keyboard for
  // focus() inside a user gesture.
  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const trimmed = query.trim();

  // Name matches: the conversation group answers "where was it" before the message group answers
  // "what was said". Same ordering as the chat list, most recent first.
  const conversations = useMemo(() => {
    if (trimmed === "") return [];
    const needle = trimmed.toLowerCase();
    const matches: ConversationMatch[] = [
      ...bots
        .filter((bot) => bot.name.toLowerCase().includes(needle))
        .map((bot): ConversationMatch => ({ kind: "bot", bot })),
      ...rooms
        .filter((room) => room.name.toLowerCase().includes(needle))
        .map((room): ConversationMatch => ({ kind: "room", room, members: roomMembers(room, bots) })),
    ];
    return matches.sort((left, right) => matchTime(right) - matchTime(left));
  }, [bots, rooms, trimmed]);

  // Stored ids resolved against what still exists, in stored order.
  const recentConversations = useMemo(() => {
    const matches: ConversationMatch[] = [];
    for (const target of recent) {
      const match: ConversationMatch | null =
        target.kind === "bot"
          ? (() => {
              const bot = bots.find((candidate) => candidate.id === target.id);
              return bot ? { kind: "bot", bot } : null;
            })()
          : (() => {
              const room = rooms.find((candidate) => candidate.id === target.id);
              return room ? { kind: "room", room, members: roomMembers(room, bots) } : null;
            })();
      if (match !== null) matches.push(match);
    }
    return matches;
  }, [bots, recent, rooms]);

  const hits = result?.hits ?? [];

  const chatNameOf = useCallback(
    (hit: SearchHit) =>
      hit.roomId
        ? (rooms.find((room) => room.id === hit.roomId)?.name ?? "群聊")
        : (bots.find((bot) => bot.id === hit.botId)?.name || hit.botId),
    [bots, rooms],
  );

  const openConversation = (match: ConversationMatch) => {
    remember(
      match.kind === "bot"
        ? { kind: "bot", id: match.bot.id }
        : { kind: "room", id: match.room.id },
    );
    if (match.kind === "bot") onJump(match.bot.id);
    else onJump("", undefined, match.room.id);
    onClose();
  };

  const openHit = (hit: SearchHit) => {
    if (hit.archived) {
      setArchivedPreview(hit);
      return;
    }
    remember(hit.roomId ? { kind: "room", id: hit.roomId } : { kind: "bot", id: hit.botId });
    onJump(hit.botId, hit.messageId, hit.roomId, hit.createdAt);
    onClose();
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // Keep the list page's own Escape handling (close the sidebar) out of this.
    event.preventDefault();
    event.stopPropagation();
    if (archivedPreview !== null) {
      setArchivedPreview(null);
      return;
    }
    onClose();
  };

  const clearQuery = () => {
    setQuery("");
    setArchivedPreview(null);
    inputRef.current?.focus({ preventScroll: true });
  };

  const showNoResults = trimmed !== "" && !loading && !failed && conversations.length === 0 && hits.length === 0;

  return (
    <div
      ref={panelRef}
      className={cx("rail-search-panel", leaving && "is-leaving")}
      onKeyDown={handleKeyDown}
      data-testid="mobile-search-panel"
    >
      <div className="rail-search-panel-header">
        <button
          type="button"
          className="rail-modern-menu-btn rail-search-back"
          aria-label="关闭搜索"
          onClick={onClose}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>
        <div className="rail-telegram-search rail-search-field">
          <Search size={15} className="rail-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            role="searchbox"
            inputMode="search"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label="搜索"
            placeholder="搜索"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setArchivedPreview(null);
            }}
            onTouchEnd={(event) => {
              // Already-focused input on iOS: blur+focus inside this tap brings the keyboard back.
              const el = event.currentTarget;
              if (document.activeElement === el) {
                el.blur();
                el.focus();
              }
            }}
          />
          {query !== "" && (
            <button
              type="button"
              className="rail-search-clear"
              aria-label="清空搜索"
              onClick={clearQuery}
            >
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="rail-search-panel-body">
        {archivedPreview !== null ? (
          <div className="archived-preview-card rail-search-archived">
            <div className="archived-preview-header">
              <span className="archived-badge">
                <Archive size={12} aria-hidden="true" /> 已归档对话
              </span>
              <span className="archived-bot-name">{chatNameOf(archivedPreview)}</span>
              <span className="archived-time">{formatTime(archivedPreview.createdAt)}</span>
              <button
                type="button"
                className="archived-back-btn"
                onClick={() => setArchivedPreview(null)}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                <span>返回结果</span>
              </button>
            </div>
            <div className="archived-preview-content">
              <p className="archived-preview-text">
                {renderHighlightedSnippet(archivedPreview.snippet, archivedPreview.highlights)}
              </p>
              <div className="archived-preview-notice">
                * 本记录来自过往已被重置并归档的旧会话，支持查阅与检索。
              </div>
            </div>
          </div>
        ) : trimmed === "" ? (
          recentConversations.length > 0 ? (
            <section className="rail-search-section" aria-label="最近">
              <div className="rail-search-section-title">
                <span>最近</span>
                <button type="button" className="rail-search-section-action" onClick={clear}>
                  清除
                </button>
              </div>
              {recentConversations.map((match) => (
                <ConversationRow
                  key={matchKey(match)}
                  match={match}
                  query=""
                  onOpen={openConversation}
                />
              ))}
            </section>
          ) : bots.length > 0 ? (
            <section className="rail-search-section" aria-label="常用助手">
              <div className="rail-search-section-title">常用助手</div>
              <div className="rail-search-bots">
                {bots.map((bot) => (
                  <button
                    key={bot.id}
                    type="button"
                    className="rail-search-bot"
                    onClick={() => openConversation({ kind: "bot", bot })}
                  >
                    <BotPeerAvatar id={bot.id} name={bot.name} avatar={bot.avatar} size={48} />
                    <span className="rail-search-bot-name">{bot.name}</span>
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <p className="rail-search-empty-text">搜索对话和消息</p>
          )
        ) : (
          <>
            {conversations.length > 0 && (
              <section className="rail-search-section" aria-label="对话">
                <div className="rail-search-section-title">对话</div>
                {conversations.map((match) => (
                  <ConversationRow
                    key={matchKey(match)}
                    match={match}
                    query={trimmed}
                    onOpen={openConversation}
                  />
                ))}
              </section>
            )}

            {loading && hits.length === 0 && conversations.length === 0 ? (
              <p className="rail-search-empty-text">正在检索消息索引…</p>
            ) : failed ? (
              <p className="rail-search-empty-text">搜索失败，请稍后重试</p>
            ) : hits.length > 0 ? (
              <section className="rail-search-section" aria-label="消息">
                <div className="rail-search-section-title">消息</div>
                {hits.map((hit, index) => (
                  <button
                    key={`${hit.roomId ?? hit.botId}:${hit.messageId ?? String(index)}`}
                    type="button"
                    className="rail-search-hit"
                    onClick={() => openHit(hit)}
                    aria-label={`在 ${chatNameOf(hit)} 中查看这条消息`}
                  >
                    <span className="rail-search-hit-snippet">
                      {renderHighlightedSnippet(hit.snippet, hit.highlights)}
                    </span>
                    <span className="rail-search-hit-meta">
                      <span className="rail-search-hit-chat">{chatNameOf(hit)}</span>
                      {hit.archived && (
                        <span className="hit-archived-tag">
                          <Archive size={11} aria-hidden="true" /> 归档
                        </span>
                      )}
                      <span className="rail-search-hit-time">{formatListTime(hit.createdAt)}</span>
                    </span>
                  </button>
                ))}
              </section>
            ) : null}

            {showNoResults && <p className="rail-search-empty-text">没有找到结果</p>}
          </>
        )}
      </div>
    </div>
  );
};
