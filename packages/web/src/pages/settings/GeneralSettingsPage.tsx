import React, { useEffect, useState } from "react";
import type {
  Preferences,
  PushSubscriptionView,
  ThemePreference,
  TimezoneSettings,
} from "@pibot/protocol";
import { useAuth } from "../../auth/AuthContext.js";
import { api } from "../../api/index.js";
import {
  pushSupported,
  subscribePush,
  unsubscribePush,
  type PushSubscriptionList,
} from "../../push.js";
import { Check, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  Segmented,
  Select,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  Switch,
  useConfirm,
  useToast,
} from "../../ui/index.js";
import { ThemeCard } from "./SettingsShared.js";
import { useDisplayMode } from "../../utils/displayMode.js";
import { useNotifySound } from "../../utils/notifySound.js";
import { ACCENT_PRESETS, useAccent } from "../../utils/accent.js";
import { DEFAULT_BRAND_NAME } from "@pibot/protocol";
import { useBranding } from "../../branding/BrandingContext.js";
import { useUiStyle } from "../../utils/uiStyle.js";

export function deviceLabel(brandName: string = DEFAULT_BRAND_NAME): string {
  if (typeof navigator === "undefined") return "当前设备";
  const userAgent = navigator.userAgent;
  const desktop = (typeof window !== "undefined" && window.pibotDesktop?.isDesktop === true) || /Electron\//.test(userAgent);
  const device = /iPhone|iPad/.test(userAgent)
    ? "iPhone"
    : /Macintosh/.test(userAgent)
      ? "Mac"
      : /Windows/.test(userAgent)
        ? "Windows"
        : /Linux/.test(userAgent)
          ? "Linux"
        : "设备";
  if (desktop) return `${brandName} 桌面版 · ${device === "Mac" ? "macOS" : device}`;
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Chrome\//.test(userAgent)
      ? "Chrome"
      : /Firefox\//.test(userAgent)
        ? "Firefox"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "浏览器";
  return device + " · " + browser;
}

function isIosBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod/.test(navigator.userAgent);
}

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    ("standalone" in navigator && navigator.standalone === true)
  );
}

async function subscriptionId(endpoint: string): Promise<string> {
  const data = new TextEncoder().encode(endpoint);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function formatDeviceDate(value: number | null): string {
  if (value === null) return "尚未送达";
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function browserTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function timezoneChoices(current: string): string[] {
  const all =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [];
  return all.includes(current) ? all : [current, ...all];
}

function clockIn(zone: string, at: number): string {
  try {
    return new Date(at).toLocaleTimeString("zh-CN", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

const TimezoneGroup: React.FC = () => {
  const toast = useToast();
  const [tz, setTz] = useState<TimezoneSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .getTimezone()
      .then(setTz)
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "无法加载时区"),
      );
  }, []);
  const change = async (zone: string | null) => {
    setSaving(true);
    setError(null);
    try {
      setTz(await api.updateTimezone(zone));
      toast.success("时区已更新");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存时区失败");
    } finally {
      setSaving(false);
    }
  };
  const local = browserTimezone();
  return (
    <SettingsGroup title="时区">
      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
      {tz === null ? (
        !error && <p className="settings-muted">加载中…</p>
      ) : (
        <SettingsRow
          label="服务器时区"
          description={"现在 " + clockIn(tz.timezone, tz.serverTime)}
        >
          <div className="settings-row-actions">
            <Select
              aria-label="服务器时区"
              value={tz.timezone}
              disabled={saving}
              onChange={(event) => void change(event.target.value)}
            >
              {timezoneChoices(tz.timezone).map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </Select>
            {local !== null && local !== tz.timezone && (
              <Button
                size="sm"
                disabled={saving}
                onClick={() => void change(local)}
              >
                使用本机时区
              </Button>
            )}
            {tz.custom && (
              <Button
                size="sm"
                disabled={saving}
                onClick={() => void change(null)}
              >
                恢复系统默认
              </Button>
            )}
          </div>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
};

/** macOS has a menu bar; only Windows and Linux call it the system tray. */
function trayName(): string {
  return typeof window !== "undefined" && window.pibotDesktop?.platform === "darwin" ? "菜单栏" : "托盘";
}

/** The desktop app keeps a few switches of its own (start at login, tray); null in a browser. */
function useDesktopSettings(): [
  PibotDesktopSettings | null,
  (key: keyof PibotDesktopSettings, value: boolean) => void,
] {
  const [settings, setSettings] = useState<PibotDesktopSettings | null>(null);
  useEffect(() => {
    void window.pibotDesktop?.settings().then(setSettings);
  }, []);
  const change = (key: keyof PibotDesktopSettings, value: boolean): void => {
    setSettings((current) => current && { ...current, [key]: value });
    void window.pibotDesktop?.setSetting(key, value).then(setSettings);
  };
  return [settings, change];
}

export const GeneralSettingsPage: React.FC = () => {
  const branding = useBranding();
  const { profile, updateProfile } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const [displayMode, setDisplayMode] = useDisplayMode();
  const [accent, setAccent] = useAccent();
  const [notifySound, setNotifySound] = useNotifySound();
  const [uiStyle, setUiStyle] = useUiStyle();
  const [desktop, setDesktopSetting] = useDesktopSettings();
  const android = typeof window !== "undefined" && window.pibotAndroid !== undefined;
  const androidHost = typeof window === "undefined" ? "" : window.location.host;
  // The page can be newer than the installed app; an older app has no background switch.
  const androidBackground = typeof window !== "undefined" && window.pibotAndroid?.setBackgroundEnabled !== undefined;
  const [backgroundEnabled, setBackgroundEnabled] = useState(
    () => (typeof window !== "undefined" ? window.pibotAndroid?.backgroundEnabled?.() ?? true : true),
  );
  const tray = trayName();
  const [theme, setTheme] = useState<ThemePreference>(
    profile?.preferences.theme ?? "system",
  );
  const [enterToSend, setEnterToSend] = useState(
    profile?.preferences.enterToSend ?? true,
  );
  const [notifyOnProactive, setNotifyOnProactive] = useState(
    profile?.preferences.notifyOnProactive ?? true,
  );
  const [showSilentTurns, setShowSilentTurns] = useState(
    profile?.preferences.showSilentTurns ?? false,
  );
  const [notificationPerm, setNotificationPerm] = useState<
    NotificationPermission | "unsupported"
  >(() => {
    if (typeof window !== "undefined" && "Notification" in window)
      return Notification.permission;
    return "unsupported";
  });
  const [pushDevices, setPushDevices] = useState<PushSubscriptionView[]>([]);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [pushLoading, setPushLoading] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);

  const refreshPush = async () => {
    try {
      const result = await api.request<PushSubscriptionList>(
        "/push/subscriptions",
      );
      setPushDevices(result.subscriptions);
      if (!pushSupported()) {
        setNotificationPerm("unsupported");
        setCurrentDeviceId(null);
        return;
      }
      const subscription = await Promise.race([
        navigator.serviceWorker
          .getRegistration()
          .then((registration) =>
            registration ? registration.pushManager.getSubscription() : null,
          ),
        new Promise<PushSubscription | null>((resolve) =>
          window.setTimeout(() => resolve(null), 800),
        ),
      ]);
      setCurrentDeviceId(
        subscription ? await subscriptionId(subscription.endpoint) : null,
      );
      setNotificationPerm(Notification.permission);
      setPushError(null);
    } catch (reason) {
      setPushError(
        reason instanceof Error ? reason.message : "无法加载推送设备",
      );
    }
  };

  useEffect(() => {
    if (android) return;
    void refreshPush();
  }, [android]);
  useEffect(() => {
    if (!profile) return;
    setTheme(profile.preferences.theme);
    setEnterToSend(profile.preferences.enterToSend);
    setNotifyOnProactive(profile.preferences.notifyOnProactive);
    setShowSilentTurns(profile.preferences.showSilentTurns);
  }, [profile]);

  // Like Telegram, a change applies and saves at once; a failed save puts it back.
  const savePreference = (patch: Partial<Preferences>, undo: () => void): void => {
    void updateProfile({ preferences: patch }).catch((reason: unknown) => {
      undo();
      toast.error(reason instanceof Error ? reason.message : "保存失败，请重试");
    });
  };
  const chooseTheme = (next: ThemePreference): void => {
    const previous = theme;
    setTheme(next);
    savePreference({ theme: next }, () => setTheme(previous));
  };
  const toggle =
    (key: "enterToSend" | "notifyOnProactive" | "showSilentTurns", set: (value: boolean) => void) =>
    (next: boolean): void => {
      set(next);
      savePreference({ [key]: next }, () => set(!next));
    };
  const toggleBackground = (next: boolean): void => {
    setBackgroundEnabled(next);
    window.pibotAndroid?.setBackgroundEnabled?.(next);
  };

  const requestPermission = async () => {
    if (!pushSupported()) {
      setNotificationPerm("unsupported");
      return;
    }
    setPushLoading(true);
    setPushError(null);
    try {
      const subscription = await subscribePush(deviceLabel(branding.name));
      setCurrentDeviceId(await subscriptionId(subscription.endpoint));
      setNotificationPerm(Notification.permission);
      await refreshPush();
      toast.success("推送已开启");
    } catch (reason) {
      setNotificationPerm(Notification.permission);
      setPushError(reason instanceof Error ? reason.message : "开启推送失败");
    } finally {
      setPushLoading(false);
    }
  };

  const removeDevice = async (device: PushSubscriptionView) => {
    const ok = await confirm({
      title: "移除这个设备？",
      description: "移除后，这台设备将不再收到主动消息推送。",
      confirmLabel: "移除设备",
      danger: true,
    });
    if (!ok) return;
    setPushLoading(true);
    try {
      if (device.id === currentDeviceId) {
        await unsubscribePush();
      } else {
        await api.request<void>(
          "/push/subscriptions/" + encodeURIComponent(device.id),
          {
            method: "DELETE",
          },
        );
      }
      await refreshPush();
      toast.success("设备已移除");
    } catch (reason) {
      setPushError(reason instanceof Error ? reason.message : "移除设备失败");
    } finally {
      setPushLoading(false);
    }
  };

  const sendTestNotification = async () => {
    setPushTesting(true);
    try {
      await api.request<void>("/push/test", { method: "POST" });
      toast.success("已发送");
    } catch (reason) {
      setPushError(
        reason instanceof Error ? reason.message : "发送测试通知失败",
      );
    } finally {
      setPushTesting(false);
    }
  };

  return (
    <div className="settings-content">
      <SettingsHeader title="外观与对话" />
      <SettingsGroup title="外观">
        <SettingsRow label="主题">
          <div className="settings-theme-grid">
            <ThemeCard
              value="light"
              selected={theme === "light"}
              onClick={() => chooseTheme("light")}
            />
            <ThemeCard
              value="dark"
              selected={theme === "dark"}
              onClick={() => chooseTheme("dark")}
            />
            <ThemeCard
              value="system"
              selected={theme === "system"}
              onClick={() => chooseTheme("system")}
            />
          </div>
        </SettingsRow>
        <SettingsRow label="界面风格">
          <Segmented
            label="界面风格"
            value={uiStyle}
            onChange={setUiStyle}
            options={[
              { value: "modern", label: "现代通讯" },
              { value: "classic", label: "经典工作台" },
            ]}
          />
        </SettingsRow>
        <SettingsRow label="主题强调色">
          <div
            className="settings-accent-grid"
            role="radiogroup"
            aria-label="主题强调色"
          >
            {ACCENT_PRESETS.map((preset) => {
              const selected = accent === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={preset.label}
                  className={`settings-accent-chip${selected ? " is-selected" : ""}`}
                  onClick={() => setAccent(preset.id)}
                >
                  <span
                    className={`settings-accent-dot settings-accent-dot--${preset.id}`}
                    aria-hidden="true"
                  />
                  <span>{preset.label}</span>
                  {selected && (
                    <Check
                      size={14}
                      className="settings-accent-check"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="对话">
        <SettingsRow label="对话显示">
          <Segmented
            label="对话显示"
            value={displayMode}
            onChange={setDisplayMode}
            options={[
              { value: "bot", label: "简洁" },
              { value: "debug", label: "调试" },
            ]}
          />
        </SettingsRow>
        <SettingsRow label="回车发送">
          <Switch
            checked={enterToSend}
            onChange={toggle("enterToSend", setEnterToSend)}
            label="回车发送"
          />
        </SettingsRow>
        <SettingsRow label="主动消息通知">
          <Switch
            checked={notifyOnProactive}
            onChange={toggle("notifyOnProactive", setNotifyOnProactive)}
            label="主动消息通知"
          />
        </SettingsRow>
        <SettingsRow label="显示静默巡检">
          <Switch
            checked={showSilentTurns}
            onChange={toggle("showSilentTurns", setShowSilentTurns)}
            label="显示静默巡检"
          />
        </SettingsRow>
      </SettingsGroup>
      <TimezoneGroup />
      <SettingsGroup title="通知">
        <SettingsRow label="提示音">
          <Switch
            checked={notifySound}
            onChange={setNotifySound}
            label="提示音"
          />
        </SettingsRow>
        {desktop ? (
          <SettingsRow label="桌面通知">
            <Switch
              checked={desktop.notificationsEnabled}
              onChange={(next) => setDesktopSetting("notificationsEnabled", next)}
              label="桌面通知"
            />
          </SettingsRow>
        ) : android ? (
          <>
            {androidBackground && <SettingsRow
              label="后台接收消息"
              description="通知栏会常驻一条提示。收不到时，请在系统设置里允许 BadBot 自启动和后台运行。"
            >
              <Switch
                checked={backgroundEnabled}
                onChange={toggleBackground}
                label="后台接收消息"
              />
            </SettingsRow>}
            <SettingsRow label="服务器" description={androidHost}>
              <Button size="sm" onClick={() => window.pibotAndroid?.changeServer()}>
                更换
              </Button>
            </SettingsRow>
          </>
        ) : (
          <>
            <SettingsRow
              label="此设备"
              description={
                notificationPerm === "denied"
                  ? "已被浏览器阻止，请在地址栏的网站设置中重新允许通知。"
                  : notificationPerm === "unsupported"
                    ? "当前浏览器不支持推送。"
                    : currentDeviceId !== null
                      ? "此设备已登记，可接收主动消息。"
                      : "开启后可在后台接收主动消息。"
              }
            >
              {notificationPerm === "denied" ? (
                <Badge tone="danger" dot>
                  已被浏览器阻止
                </Badge>
              ) : notificationPerm === "unsupported" ? (
                <Badge>浏览器不支持</Badge>
              ) : currentDeviceId !== null ? (
                <div className="settings-row-actions">
                  <Badge tone="success" dot>
                    已开启
                  </Badge>
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    loading={pushLoading}
                    onClick={() => {
                      const current = pushDevices.find(
                        (device) => device.id === currentDeviceId,
                      );
                      if (current) void removeDevice(current);
                    }}
                  >
                    关闭
                  </Button>
                </div>
              ) : (
                <div className="settings-row-actions">
                  <Badge>未开启</Badge>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={pushLoading}
                    onClick={() => void requestPermission()}
                  >
                    开启推送
                  </Button>
                </div>
              )}
            </SettingsRow>
            {isIosBrowser() && !isStandalone() && (
              <p className="settings-group-note settings-muted">
                在 iPhone 上需先 添加到主屏幕，再从主屏幕打开 {branding.name} 才能接收推送。
              </p>
            )}
            {typeof window !== "undefined" && !window.isSecureContext && (
              <p className="settings-group-note settings-muted">
                推送需要 HTTPS 访问。
              </p>
            )}
          </>
        )}
        {!android && pushError && (
          <p
            className="settings-inline-error settings-notification-error"
            role="alert"
          >
            {pushError}
          </p>
        )}
        {!android && <SettingsRow
          label="已登记设备"
          description="管理可以接收主动消息的浏览器设备。"
          stacked
        >
          <div className="settings-device-list">
            {pushDevices.length === 0 ? (
              <EmptyState
                compact
                title="还没有登记设备"
                description="在浏览器里开启通知后，设备会出现在这里。"
              />
            ) : (
              pushDevices.map((device) => (
                <div className="settings-device-row" key={device.id}>
                  <div>
                    <strong>{device.label}</strong>
                    <span>
                      登记于 {formatDeviceDate(device.createdAt)} · 最近送达{" "}
                      {formatDeviceDate(device.lastSuccessAt)}
                    </span>
                  </div>
                  <IconButton
                    icon={Trash2}
                    label={"移除设备 " + device.label}
                    onClick={() => void removeDevice(device)}
                  />
                </div>
              ))
            )}
          </div>
        </SettingsRow>}
        {!android && <SettingsRow
          label="测试通知"
          description="向所有已登记设备发送一条测试推送。"
        >
          <Button
            size="sm"
            disabled={pushDevices.length === 0}
            loading={pushTesting}
            onClick={() => void sendTestNotification()}
          >
            发送测试通知
          </Button>
        </SettingsRow>}
      </SettingsGroup>
      {desktop && (
        <SettingsGroup title="桌面端">
          <SettingsRow label="开机自启">
            <Switch
              checked={desktop.openAtLogin}
              onChange={(next) => setDesktopSetting("openAtLogin", next)}
              label="开机自启"
            />
          </SettingsRow>
          <SettingsRow label={`启动时最小化到${tray}`}>
            <Switch
              checked={desktop.launchMinimized}
              onChange={(next) => setDesktopSetting("launchMinimized", next)}
              label={`启动时最小化到${tray}`}
            />
          </SettingsRow>
          <SettingsRow
            label={`关闭窗口时留在${tray}`}
            description={`关掉后，关闭窗口就会退出 ${branding.name}。`}
          >
            <Switch
              checked={desktop.closeToTray}
              onChange={(next) => setDesktopSetting("closeToTray", next)}
              label={`关闭窗口时留在${tray}`}
            />
          </SettingsRow>
        </SettingsGroup>
      )}
    </div>
  );
};
