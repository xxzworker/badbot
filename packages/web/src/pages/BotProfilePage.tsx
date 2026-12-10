import React, { useEffect, useState } from "react";
import { ArrowLeft, Brain, ChevronRight, Clock, FolderOpen, Send, Users, type LucideIcon } from "lucide-react";
import { Link, useNavigate } from "../router/index.js";
import { ROUTES } from "../router/routes.js";
import { api } from "../api/index.js";
import type { FeishuChannelView, RoomConfigView, TelegramChannelView, WakeupView } from "@pibot/protocol";
import { BotAvatar, botAvatarOf } from "../components/BotAvatar.js";
import { BotPeerAvatar } from "../components/RoomAvatar.js";
import { useUiStyle } from "../utils/uiStyle.js";
import { IconButton } from "../ui/index.js";
import { BotLibraryPage } from "./settings/BotLibraryPage.js";
import { MemorySection } from "../components/MemorySection.js";
import { WakeupsSection } from "./settings/WakeupsSection.js";

export interface BotProfilePageProps {
  botId: string;
  name: string;
  avatar?: string | null | undefined;
  /** "" for the profile itself, "library" or "schedule" for its sub pages. */
  subPage: string;
  /** The bot's wakeups when the app already has them; the 定时任务 row counts the ones switched on. */
  wakeups?: WakeupView[] | undefined;
}

/** Steps back onto the entry we came from when it matches, else replaces with `to`. */
function backTo(navigate: ReturnType<typeof useNavigate>, to: string) {
  const entry = window.history.state as { prev?: unknown } | null;
  if (entry?.prev === to) window.history.back();
  else navigate(to, { replace: true });
}

/** Bot home: who it is (tap to edit), what it knows, what it does on its own, and where else it answers. */
export const BotProfilePage: React.FC<BotProfilePageProps> = ({ botId, name, avatar, subPage, wakeups }) => {
  const [uiStyle] = useUiStyle();
  const navigate = useNavigate();
  const profile = ROUTES.bot(botId);
  // Where this bot answers besides its own chat: groups it belongs to and a bound message channel.
  const [serving, setServing] = useState<{ rooms: RoomConfigView[]; channels: string[] } | null>(null);

  useEffect(() => {
    // Only the profile itself shows this row, so the sub pages do not fetch it.
    if (subPage !== "") return;
    let cancelled = false;
    const channel = <T extends { botId: string | null }>(label: string, request: Promise<T>) =>
      request.then((view) => (view.botId === botId ? label : undefined)).catch(() => undefined);
    void Promise.all([
      api.getRooms().catch(() => ({ rooms: [] as RoomConfigView[] })),
      channel("Telegram", api.request<TelegramChannelView>("/channels/telegram")),
      channel("飞书", api.request<FeishuChannelView>("/channels/feishu")),
    ])
      .then(([roomResult, telegram, feishu]) => {
        if (cancelled) return;
        setServing({
          rooms: roomResult.rooms.filter((room) => room.memberIds.includes(botId)),
          channels: [telegram, feishu].filter((label) => label !== undefined),
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [botId, subPage]);

  const handleBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      window.history.back();
    } else {
      navigate(ROUTES.chat(botId), { replace: true });
    }
  };

  let body: React.ReactNode;
  if (subPage === "library") {
    body = <BotLibraryPage botId={botId} onBack={handleBack} />;
  } else if (subPage === "schedule") {
    body = (
      <div className="settings-content bot-profile-sub">
        <header className="library-header">
          <IconButton icon={ArrowLeft} label="返回" variant="secondary" className="library-back" onClick={handleBack} />
          <h1 className="bot-profile-subtitle">定时任务</h1>
          <span className="library-header-spacer" aria-hidden="true" />
        </header>
        <WakeupsSection botId={botId} compact />
      </div>
    );
  } else if (subPage === "memory") {
    body = (
      <div className="settings-content bot-profile-sub">
        <header className="library-header">
          <IconButton icon={ArrowLeft} label="返回" variant="secondary" className="library-back" onClick={handleBack} />
          <h1 className="bot-profile-subtitle">记忆</h1>
          <span className="library-header-spacer" aria-hidden="true" />
        </header>
        <MemorySection botId={botId} />
      </div>
    );
  } else {
    const activeWakeups = wakeups?.filter((wakeup) => wakeup.paused !== true).length ?? 0;
    body = (
      <div className="bot-profile">
        <header className="bot-profile-top">
          <IconButton icon={ArrowLeft} label="返回对话" variant="secondary" className="library-back" onClick={handleBack} />
        </header>
        {/* Who the bot is, and the way into changing it: one card instead of a hero and a lone pill. */}
        <Link to={ROUTES.settings.bot(botId)} className="bot-profile-card bot-profile-id">
          <span className="bot-profile-avatar">
            {/* Same face as the chat list and header: the modern style draws the Telegram initial; classic
                resolves "no avatar yet" to the bot's own mascot, as the list does, not the generic one. */}
            {uiStyle === "classic" ? (
              <BotAvatar avatar={botAvatarOf({ id: botId, name, avatar })} />
            ) : (
              <BotPeerAvatar id={botId} name={name} avatar={avatar} size={56} />
            )}
          </span>
          <span className="bot-profile-id__text">
            <h1 className="bot-profile-name">{name}</h1>
            <span className="bot-profile-id__hint">编辑资料</span>
          </span>
          <ChevronRight size={16} className="settings-link-row__chevron" aria-hidden="true" />
        </Link>

        <BotProfileGroup title="内容">
          <ProfileRow to={ROUTES.botLibrary(botId)} icon={FolderOpen} label="资料库" />
          <ProfileRow to={ROUTES.botMemory(botId)} icon={Brain} label="记忆" />
        </BotProfileGroup>

        <BotProfileGroup title="自动化">
          <ProfileRow
            to={ROUTES.botSchedule(botId)}
            icon={Clock}
            label="定时任务"
            value={activeWakeups > 0 ? `${String(activeWakeups)} 个开启` : undefined}
          />
        </BotProfileGroup>

        {serving !== null && (serving.rooms.length > 0 || serving.channels.length > 0) && (
          <BotProfileGroup title="群聊与渠道">
            {serving.rooms.map((room) => (
              <ProfileRow key={room.id} to={ROUTES.room(room.id)} icon={Users} label={room.name} />
            ))}
            {serving.channels.length > 0 && (
              <ProfileRow to={ROUTES.settings.channels} icon={Send} label="消息渠道" value={serving.channels.join("、")} />
            )}
          </BotProfileGroup>
        )}
      </div>
    );
  }
  return <div className="bot-profile-shell">{body}</div>;
};

/** A titled card of rows: every group on the page has a title, so none looks like an afterthought. */
const BotProfileGroup: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="bot-profile-group">
    <h2 className="bot-profile-group__title">{title}</h2>
    <nav className="bot-profile-card" aria-label={title}>
      {children}
    </nav>
  </section>
);

const ProfileRow: React.FC<{ to: string; icon: LucideIcon; label: string; value?: string | undefined }> = ({
  to,
  icon: Icon,
  label,
  value,
}) => (
  <Link to={to} className="settings-link-row">
    <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
    <span>{label}</span>
    {value !== undefined && <em className="settings-link-row__value">{value}</em>}
    <ChevronRight size={16} className="settings-link-row__chevron" aria-hidden="true" />
  </Link>
);
