import React, { useCallback, useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, Eye, EyeOff, MessageCircle, MoreHorizontal } from "lucide-react";
import type {
  BotConfigView, ChannelPairing, FeishuChannelView, TelegramChannelView,
  UpdateFeishuChannelRequest, UpdateTelegramChannelRequest,
} from "@pibot/protocol";
import { api } from "../../api/index.js";
import { copyText } from "../../utils/clipboard.js";
import {
  Badge, Button, EmptyState, IconButton, Select, SettingsGroup,
  SettingsHeader, SettingsRow, Switch, TextInput, useConfirm, useToast,
} from "../../ui/index.js";

const POLL_INTERVAL_MS = 2500;
type ChannelView = TelegramChannelView | FeishuChannelView;
type ChannelCommonUpdate = Pick<UpdateTelegramChannelRequest, "enabled" | "botId" | "pairing">;

const FEISHU_FIELDS = [
  { key: "appId", id: "fs-app-id", label: "App ID", placeholder: "cli_xxx", type: "text" },
  { key: "appSecret", id: "fs-app-secret", label: "App Secret", placeholder: "输入 App Secret", type: "password" },
] as const;

function channelStatus(view: ChannelView, username?: string | null): { label: string; tone: "success" | "neutral" | "danger" } {
  if (!view.enabled) return { label: "已停用", tone: "neutral" };
  if (view.status === "connected") return { label: username ? `已连接 @${username}` : "已连接", tone: "success" };
  if (view.status === "connecting") return { label: "连接中", tone: "neutral" };
  if (view.status === "error") return { label: "错误", tone: "danger" };
  return { label: "已停用", tone: "neutral" };
}

function formatRemaining(expiresAt: number, now: number): string {
  const totalSeconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

function useChannel<V extends ChannelView, U extends object>(path: string) {
  const toast = useToast();
  const [view, setView] = useState<V | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const viewRef = useRef<V | null>(null);

  const apply = useCallback((next: V) => {
    viewRef.current = next;
    setView(next);
  }, []);

  useEffect(() => {
    let active = true;
    api.request<V>(path)
      .then((data) => { if (active) apply(data); })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : "无法加载消息渠道"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [path, apply]);

  const refresh = useCallback(async () => {
    try {
      const next = await api.request<V>(path);
      const prev = viewRef.current;
      if (prev?.pairing && !next.pairing && next.owner && prev.owner?.id !== next.owner.id) toast.success("已绑定");
      apply(next);
    } catch {
      // Background polling retries on the next interval.
    }
  }, [path, toast, apply]);

  const shouldPoll = Boolean(view && (view.pairing !== null || view.status === "connecting"));
  useEffect(() => {
    if (!shouldPoll) return;
    const tick = () => { if (document.visibilityState === "visible") void refresh(); };
    const timer = window.setInterval(tick, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [shouldPoll, refresh]);

  const put = async (data: U): Promise<V> => {
    setBusy(true);
    try {
      const next = await api.request<V>(path, { method: "PUT", body: JSON.stringify(data) });
      apply(next);
      return next;
    } finally {
      setBusy(false);
    }
  };

  const update = async (data: U): Promise<V | null> => {
    try {
      return await put(data);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "操作失败");
      return null;
    }
  };

  return { view, loading, error, busy, update, connect: put, refresh };
}

interface ChannelCardProps<D extends object> {
  name: string;
  description: string;
  view: ChannelView | null;
  status: { label: string; tone: "success" | "neutral" | "danger" } | null;
  busy: boolean;
  bots: BotConfigView[];
  now: number;
  ownerLabel: string;
  disconnectPayload: D;
  onUpdate: (data: ChannelCommonUpdate | D) => Promise<unknown>;
  renderForm: (close: () => void) => React.ReactNode;
  renderPairing: (pairing: ChannelPairing, remaining: string, cancel: React.ReactNode) => React.ReactNode;
}

function ChannelCard<D extends object>({
  name, description, view, status, busy, bots, now, ownerLabel, disconnectPayload, onUpdate, renderForm, renderPairing,
}: ChannelCardProps<D>) {
  const [formOpen, setFormOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const confirm = useConfirm();
  const gap = /^[A-Za-z]/.test(name) ? " " : "";
  const hasBot = Boolean(view?.botId && bots.some((bot) => bot.id === view.botId));

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".channels-header-actions")) return;
      setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  const handleDisconnect = async () => {
    const ok = await confirm({
      title: `断开${gap}${name}？`,
      description: "需要重新填写凭证才能再连上。",
      confirmLabel: "断开",
      danger: true,
    });
    if (ok) await onUpdate(disconnectPayload);
  };

  return (
    <SettingsGroup>
      {!view?.configured ? (
        <>
          <SettingsRow label={name} description={description}>
            {!formOpen && <Button size="sm" disabled={view === null} onClick={() => setFormOpen(true)}>连接</Button>}
          </SettingsRow>
          {formOpen && renderForm(() => setFormOpen(false))}
        </>
      ) : (
        <>
          <SettingsRow
            label={
              <div className="channels-status-label">
                <span>{name}</span>
                {status && <Badge tone={status.tone} dot>{status.label}</Badge>}
              </div>
            }
          >
            <div className="channels-header-actions">
              <Switch checked={view.enabled} disabled={busy} onChange={(enabled) => void onUpdate({ enabled })} label={`启用${gap}${name}`} />
              <IconButton
                icon={MoreHorizontal}
                label={`${name}${gap}操作`}
                active={menuOpen}
                onClick={() => setMenuOpen((current) => !current)}
              />
              {menuOpen && (
                <div className="channels-menu" role="menu">
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      void handleDisconnect();
                    }}
                  >
                    断开
                  </Button>
                </div>
              )}
            </div>
          </SettingsRow>

          {view.error && <p className="channels-error" role="alert">{view.error}</p>}

          {bots.length > 1 && (
            <SettingsRow label="对话助手">
              <Select aria-label={`${name}${gap}对话助手`} value={view.botId ?? ""} disabled={busy} onChange={(e) => void onUpdate({ botId: e.target.value || null })}>
                {!hasBot && <option value="">请选择助手</option>}
                {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </Select>
            </SettingsRow>
          )}

          {view.pairing !== null ? (
            <SettingsRow label="账号" stacked>
              {renderPairing(
                view.pairing,
                formatRemaining(view.pairing.expiresAt, now),
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onUpdate({ pairing: "cancel" })}>取消</Button>,
              )}
            </SettingsRow>
          ) : (
            <SettingsRow label="账号">
              <div className="channels-owner-row">
                <span className={view.owner ? "channels-owner" : "channels-owner is-empty"}>{view.owner ? ownerLabel : "未绑定"}</span>
                <Button size="sm" disabled={busy} onClick={() => void onUpdate({ pairing: "start" })}>{view.owner ? "更换" : "绑定账号"}</Button>
              </div>
            </SettingsRow>
          )}
        </>
      )}
    </SettingsGroup>
  );
}

const ConnectForm: React.FC<{
  busy: boolean; canSubmit: boolean; helpHref: string; helpLabel: string;
  onSubmit: () => Promise<unknown>; onCancel: () => void; children: (hasError: boolean) => React.ReactNode;
}> = ({ busy, canSubmit, helpHref, helpLabel, onSubmit, onCancel, children }) => {
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setError(null);
    try {
      await onSubmit();
      onCancel();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "连接失败");
    }
  };

  return (
    <form className="channels-connect-form" onSubmit={(e) => void handleSubmit(e)} onChange={() => { if (error) setError(null); }}>
      {children(error !== null)}
      {error && <p className="settings-inline-error channels-form-error" role="alert">{error}</p>}
      <div className="channels-connect-footer">
        <a className="settings-key-link channels-help-link" href={helpHref} target="_blank" rel="noreferrer">
          {helpLabel}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
        <div className="channels-form-actions">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
          <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!canSubmit}>连接</Button>
        </div>
      </div>
    </form>
  );
};

const TelegramConnectForm: React.FC<{
  busy: boolean; onConnect: (data: UpdateTelegramChannelRequest) => Promise<unknown>; onCancel: () => void;
}> = ({ busy, onConnect, onCancel }) => {
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);

  return (
    <ConnectForm busy={busy} canSubmit={Boolean(token.trim())} helpHref="https://t.me/BotFather" helpLabel="从 @BotFather 获取" onSubmit={() => onConnect({ token: token.trim() })} onCancel={onCancel}>
      {(hasError) => (
        <div className="channels-input-item">
          <label className="channels-input-label" htmlFor="tg-bot-token">Bot Token</label>
          <div className="settings-secret-input channel-token-form">
            <TextInput
              id="tg-bot-token"
              aria-label="Bot Token"
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="粘贴 Bot Token"
              aria-invalid={hasError}
            />
            <IconButton size="sm" icon={showToken ? EyeOff : Eye} label={showToken ? "隐藏 Token" : "显示 Token"} onClick={() => setShowToken((current) => !current)} />
          </div>
        </div>
      )}
    </ConnectForm>
  );
};

const FeishuConnectForm: React.FC<{
  busy: boolean;
  onConnect: (data: UpdateFeishuChannelRequest) => Promise<unknown>; onCancel: () => void;
}> = ({ busy, onConnect, onCancel }) => {
  const [form, setForm] = useState({ appId: "", appSecret: "" });
  const appId = form.appId.trim();
  const appSecret = form.appSecret.trim();

  return (
    <ConnectForm busy={busy} canSubmit={Boolean(appId && appSecret)} helpHref="https://open.feishu.cn/app" helpLabel="飞书开放平台" onSubmit={() => onConnect({ appId, appSecret })} onCancel={onCancel}>
      {() => (
        <>
          <div className="channels-feishu-inputs">
            {FEISHU_FIELDS.map((field) => (
              <div key={field.key} className="channels-input-item">
                <label className="channels-input-label" htmlFor={field.id}>{field.label}</label>
                <TextInput
                  id={field.id}
                  aria-label={field.label}
                  type={field.type}
                  value={form[field.key]}
                  onChange={(e) => setForm((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  placeholder={field.placeholder}
                />
              </div>
            ))}
          </div>
          <span className="channels-input-hint">在飞书开放平台「事件与回调」选择「使用长连接接收事件」，并添加「接收消息」事件。</span>
        </>
      )}
    </ConnectForm>
  );
};

/** The QR encoder loads only when a pairing code is on screen, so it stays out of the first-screen bundle. */
const PairingQr: React.FC<{ value: string }> = ({ value }) => {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void import("uqr").then(({ renderSVG }) => {
      if (live) setSvg(renderSVG(value, { border: 0, pixelSize: 4 }));
    });
    return () => {
      live = false;
    };
  }, [value]);
  if (svg === null) return null;
  return <span className="channels-pairing__qr" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />;
};

export const ChannelsSettingsPage: React.FC = () => {
  const toast = useToast();
  const telegram = useChannel<TelegramChannelView, UpdateTelegramChannelRequest>("/channels/telegram");
  const feishu = useChannel<FeishuChannelView, UpdateFeishuChannelRequest>("/channels/feishu");
  const [bots, setBots] = useState<BotConfigView[]>([]);
  const [botsLoading, setBotsLoading] = useState(true);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let active = true;
    api.getBots()
      .then((result) => { if (active) setBots(result.bots); })
      .catch((reason) => { if (active) setBotsError(reason instanceof Error ? reason.message : "无法加载消息渠道"); })
      .finally(() => { if (active) setBotsLoading(false); });
    return () => { active = false; };
  }, []);

  const tgExpiresAt = telegram.view?.pairing?.expiresAt ?? null;
  const fsExpiresAt = feishu.view?.pairing?.expiresAt ?? null;
  const { refresh: refreshTelegram } = telegram;
  const { refresh: refreshFeishu } = feishu;

  useEffect(() => {
    if (tgExpiresAt === null && fsExpiresAt === null) return;
    let tgFired = false;
    let fsFired = false;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (document.visibilityState !== "visible") return;
      if (tgExpiresAt !== null && current >= tgExpiresAt && !tgFired) { tgFired = true; void refreshTelegram(); }
      if (fsExpiresAt !== null && current >= fsExpiresAt && !fsFired) { fsFired = true; void refreshFeishu(); }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [tgExpiresAt, fsExpiresAt, refreshTelegram, refreshFeishu]);

  const copy = (text: string) => void copyText(text).then((ok) => (ok ? toast.success("已复制") : toast.error("复制失败")));

  if (telegram.loading || feishu.loading || botsLoading) {
    return <div className="settings-content"><div className="settings-loading">正在加载消息渠道…</div></div>;
  }

  if (!telegram.view || botsError) {
    return (
      <div className="settings-content">
        <SettingsHeader title="消息渠道" />
        <EmptyState icon={MessageCircle} title="暂时无法加载消息渠道" description={telegram.error ?? botsError ?? "请检查服务是否正常运行后重试。"} />
      </div>
    );
  }

  const tgView = telegram.view;
  return (
    <div className="settings-content">
      <SettingsHeader title="消息渠道" />

      <ChannelCard
        name="Telegram"
        description="用 Telegram 私聊你的助手"
        view={tgView}
        status={channelStatus(tgView, tgView.botUsername)}
        busy={telegram.busy}
        bots={bots}
        now={now}
        ownerLabel={tgView.owner?.label ?? "已绑定"}
        disconnectPayload={{ token: "" }}
        onUpdate={telegram.update}
        renderForm={(close) => <TelegramConnectForm busy={telegram.busy} onConnect={telegram.connect} onCancel={close} />}
        renderPairing={(pairing, remaining, cancel) => {
          const deepLink = tgView.botUsername
            ? `https://t.me/${encodeURIComponent(tgView.botUsername)}?start=${encodeURIComponent(pairing.code)}`
            : null;
          return (
            <div className="channels-pairing">
              <div className="channels-pairing__actions">
                {deepLink && (
                  <>
                    <a className="ui-btn ui-btn--primary ui-btn--sm" href={deepLink} target="_blank" rel="noreferrer">
                      <span className="ui-btn__label">在 Telegram 中打开</span>
                      <ExternalLink size={14} aria-hidden="true" />
                    </a>
                    <PairingQr value={deepLink} />
                  </>
                )}
                {cancel}
              </div>
              <div className="channels-pairing__line">
                <span>{tgView.botUsername ? "或发送" : "发送"}</span>
                <code className="channels-pairing__code">/start {pairing.code}</code>
                <span>· 剩余 {remaining}</span>
              </div>
            </div>
          );
        }}
      />

      <ChannelCard
        name="飞书"
        description="用飞书私聊你的助手"
        view={feishu.view}
        status={feishu.view ? channelStatus(feishu.view) : null}
        busy={feishu.busy}
        bots={bots}
        now={now}
        ownerLabel="已绑定"
        disconnectPayload={{ appId: "" }}
        onUpdate={feishu.update}
        renderForm={(close) => <FeishuConnectForm busy={feishu.busy} onConnect={feishu.connect} onCancel={close} />}
        renderPairing={(pairing, remaining, cancel) => (
          <div className="channels-pairing__row">
            <div className="channels-pairing__line">
              <span>在飞书里私聊机器人发送</span>
              <span className="channels-pairing__code-group">
                <code className="channels-pairing__code">{pairing.code}</code>
                <IconButton size="sm" icon={Copy} label="复制配对码" onClick={() => copy(pairing.code)} />
              </span>
              <span>· 剩余 {remaining}</span>
            </div>
            {feishu.view?.lastEventAt === null && now > pairing.expiresAt - 9 * 60 * 1000 && (
              <div className="settings-muted">还没收到飞书消息：确认已添加「接收消息」事件并发布了应用版本。</div>
            )}
            {cancel}
          </div>
        )}
      />
    </div>
  );
};
