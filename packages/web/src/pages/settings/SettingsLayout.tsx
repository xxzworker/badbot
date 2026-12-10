import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import {
  X,
  ArrowLeft,
  ChevronRight,
  Palette,
  Bot,
  Brain,
  ChartNoAxesColumn,
  Cpu,
  Database,
  KeyRound,
  MessageCircle,
  Plug,
  Server,
  ShieldCheck,
} from "lucide-react";
import { Link, usePathname, useNavigate } from "../../router/index.js";
import { useInertSiblings } from "../../hooks/useInertSiblings.js";
import { ROUTES } from "../../router/routes.js";

/**
 * How far the scroll container must move so a focused field sits in the middle of the area the
 * keyboard leaves visible. Zero when the field is already fully visible.
 */
export function scrollDeltaToReveal(
  rect: { top: number; height: number },
  viewport: { top: number; height: number },
): number {
  if (rect.top >= viewport.top && rect.top + rect.height <= viewport.top + viewport.height) return 0;
  return rect.top + rect.height / 2 - (viewport.top + viewport.height / 2);
}
import { useAuth } from "../../auth/AuthContext.js";
import { Avatar, IconButton, cx } from "../../ui/index.js";
import {
  AccountSettingsPage,
  GeneralSettingsPage,
  ProfileSettingsPage,
  UsageSettingsPage,
} from "./SettingsPages.js";
import { ModelsSettings } from "./ModelsSettings.js";
import { ChannelsSettingsPage } from "./ChannelsSettingsPage.js";
import { McpSettingsPage } from "./McpSettingsPage.js";
import { BotsSettings } from "./BotsSettings.js";
import { MachinesSettingsPage } from "./MachinesSettingsPage.js";
import { SecuritySettingsPage } from "./SecuritySettingsPage.js";
import { DataSettingsPage } from "./DataSettingsPage.js";
import { MemorySettingsPage } from "./MemorySettingsPage.js";
import { mountedSettingsPaths } from "./settingsPaths.js";

interface NavItem {
  path: string;
  label: string;
  icon: LucideIcon;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    // No heading: "通用" over an item called 通用 said the same word twice.
    label: "",
    items: [
      { path: ROUTES.settings.general, label: "通用", icon: Palette },
      { path: ROUTES.settings.channels, label: "消息渠道", icon: MessageCircle },
    ],
  },
  {
    label: "助手与能力",
    items: [
      { path: ROUTES.settings.bots, label: "助手", icon: Bot },
      { path: ROUTES.settings.models, label: "模型与密钥", icon: Cpu },
      { path: ROUTES.settings.mcp, label: "连接器", icon: Plug },
      { path: ROUTES.settings.machines, label: "远程电脑", icon: Server },
      { path: ROUTES.settings.memory, label: "长期记忆", icon: Brain },
    ],
  },
  {
    label: "账户与安全",
    items: [
      { path: ROUTES.settings.account, label: "登录与安全", icon: KeyRound },
      { path: ROUTES.settings.security, label: "权限", icon: ShieldCheck },
    ],
  },
  {
    label: "数据",
    items: [
      { path: ROUTES.settings.usage, label: "用量与账单", icon: ChartNoAxesColumn },
      { path: ROUTES.settings.data, label: "存储与备份", icon: Database },
    ],
  },
];

function isCurrent(pathname: string, itemPath: string): boolean {
  return (
    pathname === itemPath ||
    (itemPath === ROUTES.settings.bots && pathname.startsWith(`${itemPath}/`))
  );
}

export interface SettingsLayoutProps {
  onClose?: () => void;
  onResetConversation?: (botId: string) => Promise<void>;
  onBotCreated?: ((bot: import("@pibot/protocol").BotConfigView) => void) | undefined;
  /** performance.now() when the settings route opened. */
  openedAt?: number | undefined;
}

export const SettingsLayout: React.FC<SettingsLayoutProps> = ({ onClose, onResetConversation, onBotCreated, openedAt }) => {
  const pathname = usePathname();
  const navigate = useNavigate();
  const { profile } = useAuth();
  const overlayRef = useRef<HTMLDivElement>(null);
  // The first open shows App's loading shell while this chunk arrives, and the shell has already begun
  // the entrance. Starting it over from transparent flashed the whole layer; this picks it up where it is.
  const [enterDelay] = useState(() => (openedAt === undefined ? 0 : Math.min(0, openedAt - performance.now())));
  const modalPanelRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const navItems = NAV_GROUPS.flatMap((group) => group.items);
  const isProfileRoute = pathname === ROUTES.settings.profile;
  const currentItem = navItems.find((item) => isCurrent(pathname, item.path));
  const activePath = isProfileRoute ? ROUTES.settings.profile : (currentItem?.path ?? ROUTES.settings.general);
  const activeLabel = isProfileRoute
    ? "个人资料"
    : (navItems.find((item) => item.path === activePath)?.label ?? "设置");
  // Phone only: /settings is the section list, every section a page with a back arrow (as in Telegram).
  const isHome = pathname === ROUTES.settings.home;

  // Opened pages stay mounted and are only hidden: a tab switch used to throw the page away, which
  // blanked the content for one round trip, refetched everything and dropped drafts.
  const [openedPaths, setOpenedPaths] = useState<string[]>([]);
  const mountPage = (path: string) => setOpenedPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
  useEffect(() => {
    mountPage(activePath);
  }, [activePath]);
  // The active page renders in the same commit as the route change; waiting for the effect above left the pane empty for a frame.
  const mountedPaths = mountedSettingsPaths(openedPaths, activePath);

  // A hidden page keeps its own content, not its scroll offset: every tab starts at the top.
  useEffect(() => {
    if (mainRef.current !== null) mainRef.current.scrollTop = 0;
  }, [activePath]);

  // A phone keyboard shrinks the visual viewport without moving the settings layer, so the field
  // the user just tapped can end up underneath it. Scroll the content column back so the field is
  // centred in what is still visible. Narrow layouts only: a desktop window stays tall enough.
  useEffect(() => {
    const main = mainRef.current;
    if (main === null) return;
    const narrow = window.matchMedia?.("(max-width: 925px)");
    if (narrow === undefined) return;
    let timer = 0;
    const reveal = () => {
      if (!narrow.matches) return;
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || !main.contains(field)) return;
      const viewport = window.visualViewport;
      const delta = scrollDeltaToReveal(field.getBoundingClientRect(), {
        top: viewport?.offsetTop ?? 0,
        height: viewport?.height ?? window.innerHeight,
      });
      if (delta !== 0) main.scrollTop += delta;
    };
    // The keyboard animates in, so focus lands before the viewport is final; resize fires late.
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(reveal, 120);
    };
    main.addEventListener("focusin", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    return () => {
      window.clearTimeout(timer);
      main.removeEventListener("focusin", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
    };
  }, []);

  const handleClose = () => {
    if (onClose) {
      onClose();
    } else {
      navigate("/");
    }
  };

  // Close on Escape unless an inner dialog is active
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const openDialogs = document.querySelectorAll("dialog[open]");
        if (openDialogs.length > 0) return;
        handleClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // The settings center covers the whole app: the page behind it must not keep the keyboard, the tab
  // order or the tap targets, or typing here lands in the composer underneath.
  useInertSiblings(overlayRef, true);

  // Focus moves into the layer on open, and back to the control that opened it on close, so a Tab
  // after closing continues where the reader was.
  useLayoutEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalPanelRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener !== null && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // Simple accessible focus trap inside modal
  const handleKeyDownModal = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const panel = modalPanelRef.current;
    if (!panel) return;
    // Inactive pages stay mounted but hidden; they must not widen the trap's boundaries.
    const focusable = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ).filter((el) => el.getClientRects().length > 0);
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    // The panel itself takes the first focus; Shift+Tab from it wraps to the end of the layer.
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const renderPage = (path: string): React.ReactNode => {
    if (path === ROUTES.settings.profile) return <ProfileSettingsPage />;
    if (path === ROUTES.settings.account) return <AccountSettingsPage />;
    if (path === ROUTES.settings.general) return <GeneralSettingsPage />;
    if (path === ROUTES.settings.bots)
      return <BotsSettings onResetConversation={onResetConversation} onBotCreated={onBotCreated} />;
    if (path === ROUTES.settings.machines) return <MachinesSettingsPage />;
    if (path === ROUTES.settings.memory) return <MemorySettingsPage />;
    if (path === ROUTES.settings.models) return <ModelsSettings />;
    if (path === ROUTES.settings.channels) return <ChannelsSettingsPage />;
    if (path === ROUTES.settings.mcp) return <McpSettingsPage />;
    if (path === ROUTES.settings.security) return <SecuritySettingsPage />;
    if (path === ROUTES.settings.usage) return <UsageSettingsPage />;
    if (path === ROUTES.settings.data) return <DataSettingsPage />;
    return <GeneralSettingsPage />;
  };

  return (
    <div
      className="settings-modal-overlay"
      ref={overlayRef}
      style={enterDelay < 0 ? ({ "--settings-enter-delay": `${enterDelay}ms` } as React.CSSProperties) : undefined}
    >
      <div
        className="settings-modal-backdrop"
        onClick={handleClose}
        aria-hidden="true"
      />
      <div
        ref={modalPanelRef}
        className={cx("settings-modal-panel", isHome && "is-home")}
        onKeyDown={handleKeyDownModal}
        role="dialog"
        aria-modal="true"
        aria-label="设置中心"
        tabIndex={-1}
      >
        {/* Left Nav Column */}
        <aside className="settings-modal-nav">
          <div className="settings-nav-header">
            <span className="settings-nav-title">设置</span>
            <IconButton
              icon={X}
              label="关闭设置"
              size="sm"
              variant="ghost"
              className="settings-nav-close"
              onClick={handleClose}
            />
          </div>

          <Link
            to={ROUTES.settings.profile}
            className={cx("settings-nav-profile", activePath === ROUTES.settings.profile && "is-active")}
            aria-current={activePath === ROUTES.settings.profile ? "page" : undefined}
            onPointerEnter={() => mountPage(ROUTES.settings.profile)}
            onFocus={() => mountPage(ROUTES.settings.profile)}
          >
            <Avatar
              emoji={profile?.avatar ?? undefined}
              name={profile?.displayName ?? "管理员"}
              size={36}
            />
            <div className="settings-nav-profile__meta">
              <span className="settings-nav-profile__name">{profile?.displayName || "管理员"}</span>
            </div>
            <ChevronRight size={16} className="settings-nav-item__chevron" aria-hidden="true" />
          </Link>

          <nav className="settings-nav-groups" aria-label="设置导航">
            {NAV_GROUPS.map((group) => (
              <div className="settings-nav-group" key={group.label || "main"}>
                {group.label !== "" && <span className="settings-nav-group__label">{group.label}</span>}
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activePath === item.path;
                  return (
                    <Link
                      key={item.path}
                      to={item.path}
                      className={cx("settings-nav-item", active && "is-active")}
                      aria-current={active ? "page" : undefined}
                      // Start loading the page's data before the click lands, so the tab opens filled in.
                      onPointerEnter={() => mountPage(item.path)}
                      onFocus={() => mountPage(item.path)}
                    >
                      <Icon size={16} aria-hidden="true" />
                      <span>{item.label}</span>
                      <ChevronRight size={16} className="settings-nav-item__chevron" aria-hidden="true" />
                    </Link>
                  );
                })}
              </div>
            ))}
          </nav>
        </aside>

        {/* Right Content Column */}
        <div className="settings-modal-content">
          <div className="settings-content-header">
            <Link to={ROUTES.settings.home} className="settings-back-btn" aria-label="返回设置" title="返回设置">
              <ArrowLeft size={20} aria-hidden="true" />
            </Link>
            <div className="settings-content-header-title">
              {activeLabel}
            </div>
            <IconButton
              icon={X}
              label="关闭设置"
              size="sm"
              variant="ghost"
              onClick={handleClose}
            />
          </div>

          <IconButton
            icon={X}
            label="关闭设置"
            size="sm"
            variant="ghost"
            className="settings-floating-close"
            onClick={handleClose}
          />

          <main ref={mainRef} className="settings-main">
            {mountedPaths.map((path) => (
              <div key={path} className="settings-page" hidden={path !== activePath}>
                {renderPage(path)}
              </div>
            ))}
          </main>
        </div>
      </div>
    </div>
  );
};
