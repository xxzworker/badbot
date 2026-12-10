import React, { useEffect, useState } from "react";
import {
  X,
  ArrowLeft,
  Pencil,
  Clock,
  History,
  ChevronRight,
  Info,
  Users,
  Send,
  Images,
  Brain,
} from "lucide-react";
import type {
  BotConfigView,
  BotView,
  FeishuChannelView,
  RoomConfigView,
  TelegramChannelView,
  WakeupView,
} from "@pibot/protocol";
import type { Presence, SilentTurnItem } from "../types.js";
import { Link } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { IconButton, cx, useToast } from "../ui/index.js";
import { BotPeerAvatar } from "./RoomAvatar.js";
import { api } from "../api/index.js";
import { presenceLabel } from "../utils/presence.js";
import { BotLibraryContent } from "../pages/settings/BotLibraryPage.js";
import { MemorySection } from "./MemorySection.js";
import { WakeupsSection } from "../pages/settings/WakeupsSection.js";

export interface ChatDetailsPaneProps {
  /** The page the drawer opens on: the ⋮ menu's 定时任务 lands straight on "schedule". */
  initialView?: DetailsView;
  /** The drawer is sliding out: no clicks, and the exit motion is in styles/motion.css. */
  closing?: boolean;
  bot: BotView;
  presence: Presence;
  wakeups: WakeupView[];
  silentTurns: SilentTurnItem[];
  onClose: () => void;
  onToggleSilentHistory: () => void;
}

/** One front page like Telegram's profile column; media and memory open as sub-pages. */
export type DetailsView = "main" | "library" | "memory" | "schedule";

const VIEW_TITLE: Record<DetailsView, string> = {
  main: "助手信息",
  library: "媒体与链接",
  memory: "记忆",
  schedule: "定时任务",
};

export const ChatDetailsPane: React.FC<ChatDetailsPaneProps> = ({
  initialView = "main",
  closing = false,
  bot,
  presence,
  wakeups,
  silentTurns,
  onClose,
  onToggleSilentHistory,
}) => {
  const [view, setView] = useState<DetailsView>(initialView);
  const [botConfig, setBotConfig] = useState<BotConfigView | null>(null);
  const [serving, setServing] = useState<{ rooms: RoomConfigView[]; channels: string[] } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getBots()
      .then((res) => {
        if (cancelled) return;
        setBotConfig(res.bots.find((b) => b.id === bot.id) ?? null);
      })
      .catch(() => undefined);

    const channel = <T extends { botId: string | null }>(label: string, request: Promise<T>) =>
      request.then((view) => (view.botId === bot.id ? label : undefined)).catch(() => undefined);

    void Promise.all([
      api.getRooms().catch(() => ({ rooms: [] as RoomConfigView[] })),
      channel("Telegram", api.request<TelegramChannelView>("/channels/telegram")),
      channel("飞书", api.request<FeishuChannelView>("/channels/feishu")),
    ])
      .then(([roomResult, telegram, feishu]) => {
        if (cancelled) return;
        setServing({
          rooms: roomResult.rooms.filter((room) => room.memberIds.includes(bot.id)),
          channels: [telegram, feishu].filter((label): label is string => label !== undefined),
        });
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [bot.id]);

  // The name is edited in place: the pencil turns it into a field, Enter or leaving it saves, Escape
  // drops the change. The server broadcasts bot.update, so the header and sidebar follow.
  const toast = useToast();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);
  const saveName = async () => {
    if (nameDraft === null || savingName) return;
    const name = nameDraft.trim();
    if (name === "" || name === bot.name) {
      setNameDraft(null);
      return;
    }
    setSavingName(true);
    try {
      await api.updateBot(bot.id, { name });
      setNameDraft(null);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "修改名字失败");
    } finally {
      setSavingName(false);
    }
  };

  // The same words as the chat header, so the two never disagree (在线 there, 空闲 here).
  const status = presenceLabel(presence) || "在线";

  const persona = botConfig?.persona.trim() ?? "";

  return (
    <aside className={cx("chat-details-pane", closing && "is-closing")} aria-label={`${bot.name} 详情面板`}>
      <header className="chat-details-header">
        {view === "main" ? (
          <IconButton icon={X} label="关闭详情面板" size="sm" variant="ghost" onClick={onClose} />
        ) : (
          <IconButton icon={ArrowLeft} label="返回" size="sm" variant="ghost" onClick={() => setView("main")} />
        )}
        <span className="chat-details-header-title">{VIEW_TITLE[view]}</span>
        {view === "main" && (
          <Link to={ROUTES.settings.bot(bot.id)} className="chat-details-header-edit" aria-label="编辑助手" title="编辑助手">
            <Pencil size={18} aria-hidden="true" />
          </Link>
        )}
      </header>

      {view === "library" && (
        <div className="chat-details-content">
          <BotLibraryContent botId={bot.id} />
        </div>
      )}

      {view === "memory" && (
        <div className="chat-details-content">
          <MemorySection botId={bot.id} />
        </div>
      )}

      {view === "schedule" && (
        <div className="chat-details-content">
          <WakeupsSection botId={bot.id} compact />
        </div>
      )}

      {view === "main" && (
        <div className="chat-details-content">
          <div className="chat-details-hero">
            <BotPeerAvatar id={bot.id} name={bot.name} avatar={bot.avatar} size={96} gazeScope=".chat-details-hero" />
            {nameDraft === null ? (
              <h2 className="chat-details-name">
                <span className="chat-details-name-text">{bot.name}</span>
                <button
                  type="button"
                  className="chat-details-name-edit"
                  onClick={() => setNameDraft(bot.name)}
                  aria-label="修改名字"
                  title="修改名字"
                >
                  <Pencil size={15} aria-hidden="true" />
                </button>
              </h2>
            ) : (
              <input
                className="chat-details-name-input"
                value={nameDraft}
                maxLength={40}
                autoFocus
                disabled={savingName}
                aria-label="助手名字"
                onChange={(e) => setNameDraft(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => void saveName()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void saveName();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setNameDraft(null);
                  }
                }}
              />
            )}
            <span className={cx("chat-details-status", presence.kind !== "idle" && "is-busy")}>{status}</span>
          </div>

          {(persona !== "" || (serving !== null && (serving.rooms.length > 0 || serving.channels.length > 0))) && (
            <div className="chat-details-section">
              {persona !== "" && (
                <div className="chat-details-info">
                  <Info size={20} aria-hidden="true" />
                  <div className="chat-details-info-body">
                    <p className="chat-details-info-text is-clamped">{persona}</p>
                    <span className="chat-details-info-label">设定</span>
                  </div>
                </div>
              )}
              {serving !== null && serving.rooms.length > 0 && (
                <div className="chat-details-info">
                  <Users size={20} aria-hidden="true" />
                  <div className="chat-details-info-body">
                    <p className="chat-details-info-text">
                      {serving.rooms.map((r, i) => (
                        <React.Fragment key={r.id}>
                          {i > 0 && "、"}
                          <Link to={ROUTES.room(r.id)} className="chat-details-link">
                            {r.name}
                          </Link>
                        </React.Fragment>
                      ))}
                    </p>
                    <span className="chat-details-info-label">所在群聊</span>
                  </div>
                </div>
              )}
              {serving !== null && serving.channels.length > 0 && (
                <Link to={ROUTES.settings.channels} className="chat-details-info is-link">
                  <Send size={20} aria-hidden="true" />
                  <div className="chat-details-info-body">
                    <p className="chat-details-info-text">{serving.channels.join("、")}</p>
                    <span className="chat-details-info-label">外部渠道</span>
                  </div>
                </Link>
              )}
            </div>
          )}

          <nav className="chat-details-section" aria-label="助手内容">
            <button type="button" className="chat-details-row" onClick={() => setView("library")}>
              <Images size={20} aria-hidden="true" />
              <span className="chat-details-row-label">媒体与链接</span>
              <ChevronRight size={16} className="chat-details-row-chevron" aria-hidden="true" />
            </button>
            <button type="button" className="chat-details-row" onClick={() => setView("memory")}>
              <Brain size={20} aria-hidden="true" />
              <span className="chat-details-row-label">记忆</span>
              <ChevronRight size={16} className="chat-details-row-chevron" aria-hidden="true" />
            </button>
            <button type="button" className="chat-details-row" onClick={() => setView("schedule")}>
              <Clock size={20} aria-hidden="true" />
              <span className="chat-details-row-label">定时任务</span>
              {wakeups.length > 0 && <span className="chat-details-row-value">{wakeups.length}</span>}
              <ChevronRight size={16} className="chat-details-row-chevron" aria-hidden="true" />
            </button>
            {silentTurns.length > 0 && (
              <button type="button" className="chat-details-row" onClick={onToggleSilentHistory}>
                <History size={20} aria-hidden="true" />
                <span className="chat-details-row-label">后台巡检历史</span>
                <span className="chat-details-row-value">{silentTurns.length}</span>
                <ChevronRight size={16} className="chat-details-row-chevron" aria-hidden="true" />
              </button>
            )}
          </nav>
        </div>
      )}
    </aside>
  );
};
