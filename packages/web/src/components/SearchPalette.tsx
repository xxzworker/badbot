import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotId, BotView, RoomView, SearchHit } from "@pibot/protocol";
import {
  Archive,
  ArrowLeft,
  Bot,
  Brain,
  ChartNoAxesColumn,
  Cpu,
  Database,
  KeyRound,
  type LucideIcon,
  MessageCircle,
  Palette,
  Plug,
  Search,
  ShieldCheck,
  UserRound,
  X,
} from "lucide-react";
import { formatTime } from "../utils/format.js";
import { useInertSiblings } from "../hooks/useInertSiblings.js";
import { useSearchHits } from "../hooks/useSearchHits.js";
import type { ConversationKey } from "../types.js";
import { IconButton, Kbd } from "../ui/index.js";
import { BotAvatar, botAvatarOf } from "./BotAvatar.js";
import { RoomAvatar, roomMembers } from "./RoomAvatar.js";
import { renderHighlightedSnippet, renderHighlightedText } from "./searchHighlight.js";

interface SettingSearchItem {
  path: string;
  label: string;
  category: string;
  icon: LucideIcon;
}

const SETTINGS_SEARCH_ITEMS: SettingSearchItem[] = [
  { path: "/settings/profile", label: "个人资料", category: "账户与安全", icon: UserRound },
  { path: "/settings/account", label: "登录与安全", category: "账户与安全", icon: KeyRound },
  { path: "/settings/security", label: "权限设置", category: "账户与安全", icon: ShieldCheck },
  { path: "/settings/general", label: "通用设置", category: "偏好", icon: Palette },
  { path: "/settings/channels", label: "消息渠道", category: "偏好", icon: MessageCircle },
  { path: "/settings/bots", label: "助手管理", category: "助手与模型", icon: Bot },
  { path: "/settings/models", label: "模型与密钥", category: "助手与模型", icon: Cpu },
  { path: "/settings/mcp", label: "连接器 (MCP)", category: "助手与模型", icon: Plug },
  { path: "/settings/memory", label: "长期记忆", category: "助手与模型", icon: Brain },
  { path: "/settings/usage", label: "用量与账单", category: "系统", icon: ChartNoAxesColumn },
  { path: "/settings/data", label: "存储与备份", category: "系统", icon: Database },
];

export interface SearchPaletteProps {
  open: boolean;
  onClose: () => void;
  bots: BotView[];
  rooms: RoomView[];
  activeBotId: BotId | null;
  scope?: ConversationKey | undefined;
  lastMessages?: Record<BotId, { text: string }> | undefined;
  lastRoomMessages?: Record<string, { text: string }> | undefined;
  onSelectMessage: (botId: BotId, messageId?: string, roomId?: string, createdAt?: number) => void;
  onNavigateSettings?: ((path: string) => void) | undefined;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Focusable descendants that are actually drawn: a collapsed result list keeps its buttons in the DOM. */
function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (root === null) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getClientRects().length > 0
  );
}

type SelectableItem =
  | { type: "bot"; bot: BotView }
  | { type: "room"; room: RoomView }
  | { type: "setting"; setting: SettingSearchItem }
  | { type: "hit"; hit: SearchHit };

export const SearchPalette: React.FC<SearchPaletteProps> = ({
  open,
  onClose,
  bots,
  rooms,
  scope,
  lastMessages,
  lastRoomMessages,
  onSelectMessage,
  onNavigateSettings,
}) => {
  const [query, setQuery] = useState("");
  const [scoped, setScoped] = useState<ConversationKey | undefined>(scope);
  const [archivedPreview, setArchivedPreview] = useState<SearchHit | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const { loading, failed, groups, allHits } = useSearchHits(query, open, bots, rooms, scoped);

  // The palette covers the page: nothing behind it may keep the tab order or the pointer.
  useInertSiblings(backdropRef, open);

  // Focus synchronously in the same tap that opened the palette: iOS only raises the
  // keyboard for focus() inside a user gesture.
  useLayoutEffect(() => {
    if (open) {
      openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setScoped(scope);
      setArchivedPreview(null);
      setSelectedIndex(0);
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [open, scope]);

  // Closing (Escape, a picked hit, the backdrop) returns focus to the search entry that opened the palette.
  useEffect(() => {
    if (!open) return;
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener !== null && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  const needle = query.trim().toLowerCase();

  const filteredBots = useMemo(() => {
    if (scoped !== undefined) return [];
    if (!needle) return bots;
    return bots.filter((b) => b.name.toLowerCase().includes(needle) || b.id.toLowerCase().includes(needle));
  }, [bots, needle, scoped]);

  const filteredRooms = useMemo(() => {
    if (scoped !== undefined) return [];
    if (!needle) return rooms;
    return rooms.filter((r) => r.name.toLowerCase().includes(needle));
  }, [rooms, needle, scoped]);

  const filteredSettings = useMemo(() => {
    if (scoped !== undefined || !needle) return [];
    const isGenericSettingsQuery = needle === "设置" || needle === "settings";
    return SETTINGS_SEARCH_ITEMS.filter(
      (s) =>
        isGenericSettingsQuery ||
        s.label.toLowerCase().includes(needle) ||
        s.category.toLowerCase().includes(needle)
    );
  }, [needle, scoped]);

  const selectableItems = useMemo<SelectableItem[]>(() => {
    const list: SelectableItem[] = [];
    for (const bot of filteredBots) {
      list.push({ type: "bot", bot });
    }
    for (const room of filteredRooms) {
      list.push({ type: "room", room });
    }
    for (const setting of filteredSettings) {
      list.push({ type: "setting", setting });
    }
    for (const hit of allHits) {
      list.push({ type: "hit", hit });
    }
    return list;
  }, [filteredBots, filteredRooms, filteredSettings, allHits]);

  const safeSelectedIndex = selectableItems.length === 0 ? 0 : Math.min(selectedIndex, selectableItems.length - 1);

  // A new query or scope starts the highlight at the top of the list again.
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, scoped]);

  useEffect(() => {
    document.getElementById(`search-item-${String(safeSelectedIndex)}`)?.scrollIntoView?.({ block: "nearest" });
  }, [safeSelectedIndex]);

  const getBotMeta = (bId: BotId) => {
    const b = bots.find((item) => item.id === bId);
    return { name: b?.name || bId };
  };

  const handleHitClick = (hit: SearchHit) => {
    if (hit.archived) {
      setArchivedPreview(hit);
      return;
    }
    onSelectMessage(hit.botId, hit.messageId, hit.roomId, hit.createdAt);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (archivedPreview) {
        setArchivedPreview(null);
      } else {
        onClose();
      }
      return;
    }

    if (e.key === "Tab") {
      const focusable = focusableIn(modalRef.current);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === modalRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }

    if (selectableItems.length === 0 || archivedPreview) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1 < selectableItems.length ? prev + 1 : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 >= 0 ? prev - 1 : Math.max(0, selectableItems.length - 1)));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const currentItem = selectableItems[safeSelectedIndex];
      if (!currentItem) return;
      if (currentItem.type === "bot") {
        onSelectMessage(currentItem.bot.id);
        onClose();
      } else if (currentItem.type === "room") {
        onSelectMessage("", undefined, currentItem.room.id);
        onClose();
      } else if (currentItem.type === "setting") {
        onNavigateSettings?.(currentItem.setting.path);
        onClose();
      } else if (currentItem.type === "hit") {
        handleHitClick(currentItem.hit);
      }
    }
  };

  if (!open) {
    return null;
  }

  const scopedChat = (() => {
    if (scoped === undefined) return null;
    if (scoped.startsWith("room:")) {
      const roomId = scoped.slice(5);
      const room = rooms.find((r) => r.id === roomId);
      return {
        name: room?.name ?? "群聊",
        avatar: (
          <RoomAvatar
            room={room ?? { id: roomId, name: "群聊", avatar: null }}
            members={room ? roomMembers(room, bots) : []}
            size={18}
          />
        ),
      };
    }
    const botId = scoped.slice(4);
    const bot = bots.find((b) => b.id === botId);
    return {
      name: bot?.name || botId,
      avatar: <BotAvatar avatar={botAvatarOf(bot ?? { id: botId })} animated={false} />,
    };
  })();

  let runningIndex = 0;

  return (
    <div
      className="search-palette-backdrop"
      ref={backdropRef}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={scopedChat !== null ? "搜索这段聊天" : "搜索助手、聊天与设置"}
    >
      <div
        className="search-palette-modal"
        ref={modalRef}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="search-palette-bar">
          <IconButton
            icon={ArrowLeft}
            label="关闭搜索"
            size="sm"
            variant="ghost"
            className="search-palette-back"
            onClick={onClose}
          />
          <span className="search-palette-title" aria-hidden="true">
            搜索
          </span>
          <div className="search-palette-field">
            <Search size={18} className="search-bar-icon" aria-hidden="true" />
            {scopedChat !== null && (
              <span className="search-scope-chip">
                <span className="search-scope-avatar" aria-hidden="true">
                  {scopedChat.avatar}
                </span>
                <span className="search-scope-name">{scopedChat.name}</span>
                <button
                  type="button"
                  className="search-scope-clear"
                  aria-label="改为搜索全部"
                  onClick={() => {
                    setScoped(undefined);
                    inputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            )}
            <input
              ref={inputRef}
              type="search"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="search-palette-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Backspace" && query === "" && scoped !== undefined) {
                  e.preventDefault();
                  setScoped(undefined);
                }
              }}
              onTouchEnd={(e) => {
                const el = e.currentTarget;
                if (document.activeElement === el) {
                  el.blur();
                  el.focus();
                }
              }}
              placeholder={scopedChat !== null ? "搜索这段聊天…" : "搜索助手、聊天、设置…"}
              aria-label={scopedChat !== null ? "搜索这段聊天" : "搜索助手、聊天与设置"}
            />
            {query && (
              <IconButton
                icon={X}
                label="清空关键词"
                size="sm"
                variant="ghost"
                onClick={() => setQuery("")}
              />
            )}
          </div>
          <span className="search-esc-hint">
            <Kbd>ESC</Kbd>
          </span>
        </div>

        <div className="search-palette-body">
          {archivedPreview ? (
            <div className="archived-preview-card">
              <div className="archived-preview-header">
                <span className="archived-badge">
                  <Archive size={12} aria-hidden="true" /> 已归档对话
                </span>
                <span className="archived-bot-name">
                  {archivedPreview.roomId
                    ? (rooms.find((r) => r.id === archivedPreview.roomId)?.name ?? "群聊")
                    : getBotMeta(archivedPreview.botId).name}
                </span>
                <span className="archived-time">
                  {formatTime(archivedPreview.createdAt)}
                </span>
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
                  {renderHighlightedSnippet(
                    archivedPreview.snippet,
                    archivedPreview.highlights
                  )}
                </p>
                <div className="archived-preview-notice">
                  * 本记录来自过往已被重置并归档的旧会话，支持查阅与检索。
                </div>
              </div>
            </div>
          ) : (
            <div className="search-palette-list" role="listbox" aria-label="搜索结果">
              {filteredBots.length > 0 && (
                <div className="search-category-group">
                  <div className="search-section-header">助手</div>
                  <div className="search-targets-list">
                    {filteredBots.map((bot) => {
                      const itemIndex = runningIndex++;
                      const isFocused = itemIndex === safeSelectedIndex;
                      const preview = lastMessages?.[bot.id]?.text;
                      return (
                        <div
                          key={bot.id}
                          id={`search-item-${String(itemIndex)}`}
                          className={`search-hit-item search-target-item ${isFocused ? "is-focused" : ""}`}
                          onClick={() => {
                            onSelectMessage(bot.id);
                            onClose();
                          }}
                          onMouseEnter={() => setSelectedIndex(itemIndex)}
                          role="option"
                          tabIndex={-1}
                          aria-selected={isFocused}
                        >
                          <div className="search-target-avatar">
                            <BotAvatar avatar={botAvatarOf(bot)} animated={false} />
                          </div>
                          <div className="search-target-info">
                            <div className="search-target-title">
                              {renderHighlightedText(bot.name, query)}
                            </div>
                            <div className="search-target-subtitle">
                              {preview || "助手"}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {filteredRooms.length > 0 && (
                <div className="search-category-group">
                  <div className="search-section-header">群聊</div>
                  <div className="search-targets-list">
                    {filteredRooms.map((room) => {
                      const itemIndex = runningIndex++;
                      const isFocused = itemIndex === safeSelectedIndex;
                      const members = roomMembers(room, bots);
                      const preview =
                        lastRoomMessages?.[room.id]?.text ||
                        (members.length > 0 ? members.map((b) => b.name).join(", ") : "群聊");
                      return (
                        <div
                          key={room.id}
                          id={`search-item-${String(itemIndex)}`}
                          className={`search-hit-item search-target-item ${isFocused ? "is-focused" : ""}`}
                          onClick={() => {
                            onSelectMessage("", undefined, room.id);
                            onClose();
                          }}
                          onMouseEnter={() => setSelectedIndex(itemIndex)}
                          role="option"
                          tabIndex={-1}
                          aria-selected={isFocused}
                        >
                          <div className="search-target-avatar">
                            <RoomAvatar room={room} members={members} size={36} />
                          </div>
                          <div className="search-target-info">
                            <div className="search-target-title">
                              {renderHighlightedText(room.name, query)}
                            </div>
                            <div className="search-target-subtitle">
                              {preview}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {filteredSettings.length > 0 && (
                <div className="search-category-group">
                  <div className="search-section-header">设置</div>
                  <div className="search-targets-list">
                    {filteredSettings.map((setting) => {
                      const itemIndex = runningIndex++;
                      const isFocused = itemIndex === safeSelectedIndex;
                      const Icon = setting.icon;
                      return (
                        <div
                          key={setting.path}
                          id={`search-item-${String(itemIndex)}`}
                          className={`search-hit-item search-target-item ${isFocused ? "is-focused" : ""}`}
                          onClick={() => {
                            onNavigateSettings?.(setting.path);
                            onClose();
                          }}
                          onMouseEnter={() => setSelectedIndex(itemIndex)}
                          role="option"
                          tabIndex={-1}
                          aria-selected={isFocused}
                        >
                          <div className="search-target-avatar search-setting-icon">
                            <Icon size={18} aria-hidden="true" />
                          </div>
                          <div className="search-target-info">
                            <div className="search-target-title">
                              {renderHighlightedText(setting.label, query)}
                            </div>
                            <div className="search-target-subtitle">
                              {setting.category}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {needle && (
                <div className="search-category-group">
                  {loading ? (
                    <div className="search-loading-text">正在检索消息索引…</div>
                  ) : failed ? (
                    <div className="search-empty-text">搜索失败，请稍后重试</div>
                  ) : groups.length > 0 ? (
                    <>
                      <div className="search-section-header">消息记录</div>
                      <div className="search-groups-list">
                        {groups.map((group) => (
                          <div key={group.key} className="search-bot-group">
                            <div className="search-group-title">
                              <span className="group-avatar"><BotAvatar avatar={group.avatar} /></span>
                              <span className="group-name">{group.name}</span>
                              <span className="group-count">({group.hits.length} 条命中)</span>
                            </div>

                            <div className="search-hits-list">
                              {group.hits.map((hit) => {
                                const itemIndex = runningIndex++;
                                const isFocused = itemIndex === safeSelectedIndex;
                                return (
                                  <div
                                    key={`${hit.botId}-${hit.roomId ?? ""}-${hit.messageId ?? hit.createdAt}-${itemIndex}`}
                                    id={`search-item-${String(itemIndex)}`}
                                    className={`search-hit-item ${isFocused ? "is-focused" : ""}`}
                                    onClick={() => handleHitClick(hit)}
                                    onMouseEnter={() => setSelectedIndex(itemIndex)}
                                    role="option"
                                    tabIndex={-1}
                                    aria-selected={isFocused}
                                  >
                                    <div className="hit-meta-row">
                                      <span className={`hit-role-tag ${hit.role}`}>
                                        {hit.role === "user" ? "用户" : "助手"}
                                      </span>
                                      {hit.archived && (
                                        <span className="hit-archived-tag">
                                          <Archive size={11} aria-hidden="true" /> 归档
                                        </span>
                                      )}
                                      <span className="hit-time">
                                        {formatTime(hit.createdAt)}
                                      </span>
                                    </div>

                                    <div className="hit-snippet">
                                      {renderHighlightedSnippet(hit.snippet, hit.highlights)}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : selectableItems.length === 0 ? (
                    <div className="search-empty-text">未找到与 “{query}” 匹配的内容</div>
                  ) : null}
                </div>
              )}

              {!needle && scoped === undefined && filteredBots.length === 0 && filteredRooms.length === 0 && (
                <div className="search-hint-box">暂无对话记录</div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
