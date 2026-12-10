import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

type DesktopSettingKey = "openAtLogin" | "launchMinimized" | "closeToTray" | "notificationsEnabled";

contextBridge.exposeInMainWorld("pibotDesktop", {
  isDesktop: true,
  platform: process.platform,
  setUnread: (count: number): void => {
    if (Number.isFinite(count) && count >= 0) ipcRenderer.send("pibot-desktop-unread", Math.floor(count));
  },
  /** The modern chat shell draws the traffic lights inside its chat list card; every other page keeps them in the top band. */
  setTitlebarInCard: (inCard: boolean): void => ipcRenderer.send("pibot-desktop-titlebar", inCard === true),
  notificationsEnabled: (): Promise<boolean> => ipcRenderer.invoke("pibot-desktop-notifications-enabled"),
  show: (): void => ipcRenderer.send("pibot-desktop-show"),
  minimize: (): void => ipcRenderer.send("pibot-desktop-minimize"),
  toggleMaximize: (): void => ipcRenderer.send("pibot-desktop-toggle-maximize"),
  close: (): void => ipcRenderer.send("pibot-desktop-close"),
  isMaximized: (): Promise<boolean> => ipcRenderer.invoke("pibot-desktop-is-maximized"),
  onMaximizedChange: (callback: (maximized: boolean) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, maximized: unknown): void => {
      if (typeof maximized === "boolean") callback(maximized);
    };
    ipcRenderer.on("pibot-desktop-maximized", listener);
    return () => ipcRenderer.removeListener("pibot-desktop-maximized", listener);
  },
  settings: (): Promise<unknown> => ipcRenderer.invoke("pibot-desktop-settings"),
  setSetting: (key: DesktopSettingKey, value: boolean): Promise<unknown> =>
    ipcRenderer.invoke("pibot-desktop-set-setting", key, value),
  /** The computer woke up or was unlocked. Returns an unsubscribe. */
  onResume: (callback: () => void): (() => void) => {
    const listener = (): void => callback();
    ipcRenderer.on("pibot-desktop-resume", listener);
    return () => ipcRenderer.removeListener("pibot-desktop-resume", listener);
  },
  /** The tray and the app menu open in-app pages (settings) without reloading. Returns an unsubscribe. */
  onNavigate: (callback: (path: string) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, path: unknown): void => {
      if (typeof path === "string" && path.startsWith("/")) callback(path);
    };
    ipcRenderer.on("pibot-desktop-navigate", listener);
    return () => ipcRenderer.removeListener("pibot-desktop-navigate", listener);
  },
  /** The 文件 › 新建会话 menu item (Cmd+N). Returns an unsubscribe. */
  onNewConversation: (callback: () => void): (() => void) => {
    const listener = (): void => callback();
    ipcRenderer.on("pibot-desktop-new-conversation", listener);
    return () => ipcRenderer.removeListener("pibot-desktop-new-conversation", listener);
  },
});
