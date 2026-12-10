/// <reference types="vite/client" />

/** Build-time flag from vite.config.ts: dev fixtures are in this build (the e2e build). */
declare const __PIBOT_DEV_SCENARIOS__: boolean;

declare module "prismjs/components/*.js" {
  const plugin: unknown;
  export default plugin;
}

/** The switches the desktop app keeps for itself (not on the server). */
interface PibotDesktopSettings {
  openAtLogin: boolean;
  launchMinimized: boolean;
  closeToTray: boolean;
  notificationsEnabled: boolean;
}

interface Window {
  pibotAndroid?: {
    isAndroid: () => boolean;
    notify: (json: string) => void;
    setUnread: (count: number) => void;
    notificationsEnabled: () => boolean;
    backgroundEnabled?: () => boolean;
    setBackgroundEnabled?: (enabled: boolean) => void;
    setConnectionConnected?: (connected: boolean) => void;
    changeServer: () => void;
  };
  pibotDesktop?:
    | {
        isDesktop: true;
        /** Absent in desktop builds older than the web app they load. */
        platform?: string;
        setUnread: (count: number) => void;
        setTitlebarInCard?: (inCard: boolean) => void;
        notificationsEnabled: () => Promise<boolean>;
        show: () => void;
        settings: () => Promise<PibotDesktopSettings>;
        setSetting: (key: keyof PibotDesktopSettings, value: boolean) => Promise<PibotDesktopSettings>;
        onNavigate: (callback: (path: string) => void) => () => void;
        onResume: (callback: () => void) => () => void;
        minimize?: () => void;
        toggleMaximize?: () => void;
        close?: () => void;
        isMaximized?: () => Promise<boolean>;
        onMaximizedChange?: (callback: (maximized: boolean) => void) => () => void;
      }
    | undefined;
}
