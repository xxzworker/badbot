import { app, BrowserWindow, Menu, nativeImage, nativeTheme, powerMonitor, Tray, ipcMain, session, shell, dialog, Notification, systemPreferences } from "electron";
import electronUpdater from "electron-updater";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boundsOrDefault, loadDesktopConfig, saveDesktopConfig, validateRemoteUrl, type DesktopConfig, type DesktopSettings } from "./config.js";
import { LocalServer } from "./server.js";
import { hasDeveloperIdTeam, releasePageUrl, UpdateController } from "./updater.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Every page: inside the 28px drag band. */
const TRAFFIC_LIGHTS = { x: 14, y: 14 };
/** Modern chat shell: in the first row of the chat list card (12px card inset + a 52px row), level with the ☰ button. */
const TRAFFIC_LIGHTS_IN_CARD = { x: 28, y: 32 };
/**
 * Pages other than the chat shell pad their layout by --titlebar-inset; the band above it drags the window.
 * The chat shell (html[data-shell="chat"]) has no band: the traffic lights sit inside the chat list card, which
 * reserves --traffic-lights-inset for them, and its own header areas are the drag regions (see chat.css).
 * On Windows, caption buttons sit at top-right (width ~138px), so the drag band stops before them.
 */
function titlebarBand(platform: string): string {
  const right = platform === "win32" ? "138px" : "0";
  return `html:not([data-shell="chat"])::after{content:"";position:fixed;top:0;left:0;right:${right};height:28px;-webkit-app-region:drag;pointer-events:none;z-index:2147483647}`;
}
/**
 * Full screen has no traffic lights and no band. Keep the rules applied with the insets at 0px instead of removing
 * them: an empty variable makes var() fall back to whatever each declaration names, which is a different layout
 * from 0px, so every page reflowed when the window went full screen.
 */
function titlebarCss(fullScreen: boolean): string {
  const inset = fullScreen ? "0px" : "28px";
  const lights = fullScreen || process.platform !== "darwin" ? "0px" : "76px";
  return `:root{--titlebar-inset:${inset};--traffic-lights-inset:${lights}}:root[data-shell="chat"]{--titlebar-inset:0px}${fullScreen ? "" : titlebarBand(process.platform)}`;
}
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  const localServer = new LocalServer();
  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let currentBaseUrl: string | null = null;
  let config: DesktopConfig = {};
  let unreadCount = 0;
  let quitting = false;
  let stoppingLocal = false;
  const updaterController = new UpdateController({
    enabled: app.isPackaged,
    currentVersion: app.getVersion(),
    updater: electronUpdater.autoUpdater,
    canInstall: canInstallUpdates,
    openReleasePage: (version) => void shell.openExternal(releasePageUrl(version)),
    onChange: (snapshot) => {
      refreshTrayMenu();
      installMenu();
      if (snapshot.state === "downloaded") {
        new Notification({ title: "BadBot", body: "新版本已下载，打开菜单即可重启更新" }).show();
      } else if (snapshot.state === "available") {
        new Notification({ title: "BadBot", body: `BadBot ${snapshot.version ?? ""} 已发布，打开菜单下载` }).show();
      }
    },
    onMessage: (message) => {
      void dialog.showMessageBox({ type: message.kind === "error" ? "error" : "info", title: "BadBot", message: message.text });
    },
  });

  /** Windows and Linux builds update in place unsigned; macOS needs a Developer ID signature (see hasDeveloperIdTeam). */
  function canInstallUpdates(): Promise<boolean> {
    if (process.platform !== "darwin") return Promise.resolve(true);
    const bundle = join(process.execPath, "..", "..", "..");
    return new Promise((resolve) => {
      execFile("/usr/bin/codesign", ["-dv", "--verbose=2", bundle], (_error, stdout, stderr) => resolve(hasDeveloperIdTeam(`${stdout}\n${stderr}`)));
    });
  }

  const configPath = (): string => join(app.getPath("userData"), "desktop.json");

  function isHttpUrl(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }

  function serverEntry(): string {
    if (app.isPackaged) return join(process.resourcesPath, "pibot", "server", "dist", "main.js");
    return join(__dirname, "../../server/dist/main.js");
  }

  function serverCwd(): string {
    return app.isPackaged ? join(process.resourcesPath, "pibot", "server") : join(__dirname, "../../server");
  }

  function webDir(): string {
    return app.isPackaged ? join(process.resourcesPath, "pibot", "web") : join(__dirname, "../../web/dist");
  }

  function saveBounds(): void {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    const bounds = mainWindow.getBounds();
    config.bounds = { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y };
    config.maximized = mainWindow.isMaximized();
    saveDesktopConfig(configPath(), config);
  }

  function showWindow(): void {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }

  function toggleWindow(): void {
    if (mainWindow?.isVisible() === true) mainWindow.hide();
    else showWindow();
    refreshTrayMenu();
  }

  function openExternalIfAllowed(value: string): void {
    if (isHttpUrl(value)) void shell.openExternal(value);
  }

  /** One look for the app's own error pages; `buttons` are [label, badbot:// control link] pairs. */
  function showErrorPage(title: string, detail: string, buttons: Array<[string, string]>, logs?: string, retrySeconds?: number): void {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    const actions = buttons.map(([label, link], index) => `<button class="${index === 0 ? "" : "secondary"}" onclick="location.href='${link}'">${label}</button>`).join("");
    const retry = retrySeconds === undefined ? "" : `<script>setTimeout(()=>{location.href='badbot://retry'},${retrySeconds * 1000})</script>`;
    const html = `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}body{font:15px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:720px;margin:12vh auto;padding:24px;color:#1c1c1c;background:#fff}h1{font-size:24px;font-weight:600}pre{white-space:pre-wrap;background:#f4f4f5;padding:16px;border-radius:10px;max-height:360px;overflow:auto}button{border:0;border-radius:10px;padding:11px 20px;margin-right:10px;background:#1680f3;color:#fff;font-size:15px}button.secondary{background:#8882;color:inherit}@media(prefers-color-scheme:dark){body{color:#f2f2f2;background:#161616}pre{background:#232323}}</style><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>${logs === undefined ? "" : `<pre>${escapeHtml(logs)}</pre>`}${actions}${retry}`;
    void mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }

  function showCrash(error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    showErrorPage("本地服务没有正常启动", detail, [["重新启动", "badbot://restart"]], localServer.lastLogLines || "（暂无日志）");
  }

  /** A load that fails leaves an error page (see did-fail-load), so callers have nothing to catch. */
  async function loadApp(url: string): Promise<void> {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    // The menu items that need the web app depend on this navigation: rebuild once it has started.
    installMenu();
    try {
      await mainWindow.loadURL(url);
    } catch {
      // did-fail-load already replaced the blank page with the error page.
    }
  }

  function escapeHtml(value: string): string {
    return value.replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character] ?? character);
  }

  async function stopLocalServer(): Promise<void> {
    stoppingLocal = true;
    currentBaseUrl = null;
    await localServer.stop();
    stoppingLocal = false;
  }

  async function startLocalServer(): Promise<void> {
    try {
      const result = await localServer.start({
        userDataDir: app.getPath("userData"),
        serverEntry: serverEntry(),
        webDir: webDir(),
        cwd: serverCwd(),
        executable: process.execPath,
        environment: { ...process.env, PIBOT_VERSION: app.getVersion() },
        ...(config.localPort === undefined ? {} : { preferredPort: config.localPort }),
      });
      currentBaseUrl = result.baseUrl;
      const port = Number(new URL(result.baseUrl).port);
      if (port !== config.localPort) {
        config.localPort = port;
        saveDesktopConfig(configPath(), config);
      }
      refreshTrayMenu();
      const child = localServer.process;
      child?.once("exit", () => {
        if (!quitting && !stoppingLocal) showCrash(new Error("本地服务进程已退出"));
      });
      await loadApp(result.loginUrl ?? result.baseUrl);
    } catch (error: unknown) {
      showCrash(error);
    }
  }

  async function applyMode(mode: "local" | "remote", remoteUrl?: string): Promise<void> {
    if (mode === "remote") {
      if (remoteUrl === undefined) {
        await loadChooser("请输入服务器地址");
        return;
      }
      const validation = validateRemoteUrl(remoteUrl);
      if (!validation.valid) {
        await loadChooser(validation.error);
        return;
      }
      if (validation.warning !== undefined) {
        const decision = await dialog.showMessageBox({
          type: "warning",
          buttons: ["继续", "取消"],
          defaultId: 0,
          cancelId: 1,
          title: "连接提醒",
          message: validation.warning,
        });
        if (decision.response !== 0) {
          await loadChooser(validation.warning);
          return;
        }
      }
      if (localServer.process !== null) await stopLocalServer();
      config = { ...config, mode: "remote", remoteUrl: validation.url };
      saveDesktopConfig(configPath(), config);
      currentBaseUrl = validation.url;
      refreshTrayMenu();
      await loadApp(validation.url);
      return;
    }
    if (localServer.process !== null) await stopLocalServer();
    config = { ...config, mode: "local" };
    delete config.remoteUrl;
    saveDesktopConfig(configPath(), config);
    refreshTrayMenu();
    await startLocalServer();
  }

  function openDeepLink(value: string): void {
    try {
      const url = new URL(value);
      if (url.protocol !== "badbot:") return;
      const target = url.hostname === "chat" ? url.pathname.replace(/^\//, "") : "";
      if (target === "" || currentBaseUrl === null || !isHttpUrl(currentBaseUrl)) return;
      showWindow();
      void loadApp(`${currentBaseUrl}/chat/${encodeURIComponent(target)}`);
    } catch {
      // Ignore malformed deep links.
    }
  }

  async function loadChooser(error?: string): Promise<void> {
    currentBaseUrl = null;
    refreshTrayMenu();
    installMenu();
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    showWindow();
    // Built next to main.js, so it sits inside app.asar once packaged.
    const chooser = join(__dirname, "chooser.html");
    if (!existsSync(chooser)) {
      await mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent("<meta charset='utf-8'><h1>找不到选择页面</h1>")}`);
      return;
    }
    await mainWindow.loadFile(chooser, error === undefined ? undefined : { query: { error } });
  }

  function installNavigationGuards(window: BrowserWindow): void {
    window.webContents.setWindowOpenHandler(({ url }) => {
      openExternalIfAllowed(url);
      return { action: "deny" };
    });
    window.webContents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
      // -3 is a navigation superseded by another one. A dead local server has its own page (see startLocalServer).
      if (!isMainFrame || code === -3 || config.mode !== "remote" || !isHttpUrl(url)) return;
      showErrorPage("连不上服务器", `${currentBaseUrl ?? url} 暂时连不上，请检查网络或服务器是否在运行。会自动重试。`, [["重试", "badbot://retry"], ["切换模式", "badbot://chooser"]], undefined, 8);
    });
    window.webContents.on("will-navigate", (event, url) => {
      if (url.startsWith("badbot://")) {
        event.preventDefault();
        // Only the app's own chooser and crash pages may switch servers or restart the local one;
        // a link in a chat message (a bot can be talked into writing one) must not.
        const from = window.webContents.getURL();
        if (from.startsWith("file:") || from.startsWith("data:")) handleControlLink(url);
        return;
      }
      // Dropping a file on a page navigates the main frame to file: by default, which would replace the app
      // UI with a document our preload never runs in. The chooser and the error pages are loaded by the main
      // process (loadFile/loadURL), so they never reach this branch.
      if (url.startsWith("file:")) {
        event.preventDefault();
        return;
      }
      if (!isHttpUrl(url)) return;
      const current = window.webContents.getURL();
      try {
        if (current !== "" && new URL(current).origin === new URL(url).origin) return;
      } catch {
        // Invalid browser URLs are left to Electron's default handling.
      }
      event.preventDefault();
      openExternalIfAllowed(url);
    });
    // Frames too: an iframe that resolves to file: would render local files inside the app.
    window.webContents.on("will-frame-navigate", (details) => {
      if (details.url.startsWith("file:")) details.preventDefault();
    });
  }

  function handleControlLink(url: string): void {
    if (url.startsWith("badbot://mode/local")) {
      void applyMode("local");
      return;
    }
    if (url.startsWith("badbot://mode/remote")) {
      const parsed = new URL(url);
      void applyMode("remote", parsed.searchParams.get("url") ?? undefined);
      return;
    }
    if (url === "badbot://restart") void startLocalServer();
    else if (url === "badbot://retry") {
      if (currentBaseUrl !== null) void loadApp(currentBaseUrl);
    } else if (url === "badbot://chooser") void loadChooser();
  }

  /** The menu's 新建会话: the sidebar owns the dialog, so the page runs the same action it runs for its 新建 button. */
  function newConversation(): void {
    if (currentBaseUrl === null || mainWindow === null || mainWindow.isDestroyed()) return;
    showWindow();
    mainWindow.webContents.send("pibot-desktop-new-conversation");
  }

  /** Cmd +/-/0 and the 窗口 menu's zoom entries: one step of 10%, clamped to what desktop.json accepts. */
  function applyZoom(command: "in" | "out" | "reset"): void {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    const current = config.zoomFactor ?? 1;
    const next = command === "reset" ? 1 : Math.min(2, Math.max(0.5, current + (command === "out" ? -0.1 : 0.1)));
    config.zoomFactor = Number(next.toFixed(2));
    mainWindow.webContents.setZoomFactor(config.zoomFactor);
    saveDesktopConfig(configPath(), config);
  }

  /** Desktop settings live in the web app's 通用 page (like Telegram's), so opening them never reloads the chat. */
  function openSettings(): void {
    if (currentBaseUrl === null || mainWindow === null || mainWindow.isDestroyed()) return;
    showWindow();
    mainWindow.webContents.send("pibot-desktop-navigate", "/settings/general");
  }

  async function handleUpdateMenu(): Promise<void> {
    if (updaterController.current.state === "downloaded") {
      await updaterController.install(prepareForQuit);
      return;
    }
    await updaterController.handleMenu();
  }

  function desktopSettings(): DesktopSettings {
    return {
      openAtLogin: config.openAtLogin === true,
      launchMinimized: config.launchMinimized === true,
      closeToTray: config.closeToTray !== false,
      notificationsEnabled: config.notificationsEnabled !== false,
    };
  }

  /**
   * macOS leaves getUserMedia hanging while the system microphone prompt is undecided, and forever once the
   * user has refused it; ask explicitly and answer "no" so the page can say so.
   */
  async function allowMicrophone(): Promise<boolean> {
    if (process.platform !== "darwin") return true;
    const status = systemPreferences.getMediaAccessStatus("microphone");
    if (status === "granted") return true;
    if (status === "not-determined") return systemPreferences.askForMediaAccess("microphone");
    return false;
  }

  function createTray(): void {
    // macOS menu bar icons are monochrome templates the system tints; elsewhere the colour icon reads better.
    const image =
      process.platform === "darwin"
        ? nativeImage.createFromPath(join(__dirname, "trayTemplate.png"))
        : nativeImage.createFromPath(join(__dirname, "tray.png"));
    tray = new Tray(image);
    tray.setToolTip("BadBot");
    tray.on("click", toggleWindow);
    refreshTrayMenu();
  }

  function refreshTrayMenu(): void {
    if (tray === null) return;
    const menu = Menu.buildFromTemplate([
      { label: mainWindow?.isVisible() === true ? "隐藏 BadBot" : "打开 BadBot", click: toggleWindow },
      {
        label: "关闭通知",
        type: "checkbox",
        checked: config.notificationsEnabled === false,
        click: (item) => {
          config.notificationsEnabled = !item.checked;
          saveDesktopConfig(configPath(), config);
          refreshTrayMenu();
        },
      },
      { label: "设置", enabled: currentBaseUrl !== null, click: openSettings },
      { label: "切换模式", click: () => void loadChooser() },
      { label: updaterController.menuLabel(), enabled: updaterController.menuEnabled(), click: () => void handleUpdateMenu() },
      ...(config.mode === "local" ? [{ label: "打开数据目录", click: () => void shell.openPath(join(app.getPath("userData"), "data")) }] : []),
      { type: "separator" },
      { label: "退出 BadBot", click: () => void quitApp() },
    ]);
    tray.setContextMenu(menu);
  }

  function installMenu(): void {
    // Windows and Linux get no menu bar (like Telegram); their editing shortcuts work without one.
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
      return;
    }
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: app.name,
        submenu: [
          { role: "about", label: "关于 BadBot" },
          { type: "separator" },
          { label: "设置…", accelerator: "CmdOrCtrl+,", enabled: currentBaseUrl !== null, click: openSettings },
          { label: "切换模式", click: () => void loadChooser() },
          { label: updaterController.menuLabel(), enabled: updaterController.menuEnabled(), click: () => void handleUpdateMenu() },
          { type: "separator" },
          { role: "hide", label: "隐藏 BadBot" },
          { role: "hideOthers", label: "隐藏其他" },
          { role: "unhide", label: "全部显示" },
          { type: "separator" },
          { role: "quit", label: "退出 BadBot" },
        ],
      },
      {
        label: "文件",
        submenu: [
          { label: "新建会话", accelerator: "CmdOrCtrl+N", enabled: currentBaseUrl !== null, click: newConversation },
        ],
      },
      {
        label: "编辑",
        submenu: [
          { role: "undo", label: "撤销" },
          { role: "redo", label: "重做" },
          { type: "separator" },
          { role: "cut", label: "剪切" },
          { role: "copy", label: "拷贝" },
          { role: "paste", label: "粘贴" },
          { role: "selectAll", label: "全选" },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize", label: "最小化" },
          { role: "zoom", label: "缩放" },
          { type: "separator" },
          { role: "togglefullscreen", label: "进入全屏幕" },
          { type: "separator" },
          { label: "实际大小", accelerator: "CmdOrCtrl+0", click: () => applyZoom("reset") },
          { label: "放大", accelerator: "CmdOrCtrl+=", click: () => applyZoom("in") },
          { label: "缩小", accelerator: "CmdOrCtrl+-", click: () => applyZoom("out") },
          { type: "separator" },
          { role: "close", label: "关闭窗口" },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  async function prepareForQuit(): Promise<void> {
    if (quitting) return;
    saveBounds();
    await stopLocalServer();
    quitting = true;
  }

  async function quitApp(): Promise<void> {
    if (quitting) return;
    await prepareForQuit();
    app.quit();
  }

  function installTitlebarInset(window: BrowserWindow): void {
    let key: string | null = null;
    const apply = async (): Promise<void> => {
      if (key !== null) await window.webContents.removeInsertedCSS(key).catch(() => undefined);
      key = await window.webContents.insertCSS(titlebarCss(window.isFullScreen())).catch(() => null);
    };
    window.webContents.on("did-navigate", () => {
      // The commit, not dom-ready: the insets have to exist before the page's first content frame is painted,
      // otherwise the chat list paints its header under the traffic lights and then jumps right.
      key = null;
      void apply();
    });
    // Full screen hides the traffic lights: the insets go to 0px, the rules stay.
    window.on("enter-full-screen", () => void apply());
    window.on("leave-full-screen", () => void apply());
  }

  /**
   * Chromium resets the page zoom on every load, so the saved factor is applied after each navigation commit,
   * not when the window is created. It also remembers a per-host zoom of its own, which this field overrides: the
   * saved value is the one the user last chose with Cmd +/-.
   */
  function applySavedZoom(window: BrowserWindow): void {
    const factor = config.zoomFactor ?? 1;
    if (Math.abs(window.webContents.getZoomFactor() - factor) > 0.001) window.webContents.setZoomFactor(factor);
  }

  function createWindow(): BrowserWindow {
    const bounds = boundsOrDefault(config.bounds);
    const window = new BrowserWindow({
      ...bounds,
      show: false,
      title: "BadBot",
      // What shows between pages (chooser → app) before the next one paints: no white flash in dark mode.
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#161616" : "#ffffff",
      // macOS: traffic lights in the card or drag band; Windows: frameless with custom caption buttons.
      ...(process.platform === "darwin"
        ? { titleBarStyle: "hidden" as const, trafficLightPosition: TRAFFIC_LIGHTS }
        : process.platform === "win32"
          ? { titleBarStyle: "hidden" as const }
          : {}),
      webPreferences: {
        // Sandboxed preloads must be CommonJS, hence .cts.
        preload: join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    window.setMinimumSize(360, 500);
    if (config.maximized === true) window.maximize();
    window.on("maximize", () => {
      window.webContents.send("pibot-desktop-maximized", true);
    });
    window.on("unmaximize", () => {
      window.webContents.send("pibot-desktop-maximized", false);
    });
    window.webContents.on("did-navigate", () => applySavedZoom(window));
    window.webContents.on("page-title-updated", (event) => {
      event.preventDefault();
      window.setTitle(unreadCount > 0 ? `BadBot (${unreadCount})` : "BadBot");
    });
    window.webContents.on("before-input-event", (event, input) => {
      const modifier = process.platform === "darwin" ? input.meta : input.control;
      if (modifier && input.type === "keyDown" && (input.key === "=" || input.key === "+" || input.key === "-" || input.key === "0")) {
        event.preventDefault();
        applyZoom(input.key === "0" ? "reset" : input.key === "-" ? "out" : "in");
      } else if (process.platform === "darwin" && input.meta && input.key.toLowerCase() === "w" && input.type === "keyDown") {
        event.preventDefault();
        if (config.closeToTray !== false) window.hide();
        else void quitApp();
        refreshTrayMenu();
      }
    });
    window.on("close", (event) => {
      if (quitting) return;
      event.preventDefault();
      saveBounds();
      if (config.closeToTray === false) {
        void quitApp();
        return;
      }
      window.hide();
      refreshTrayMenu();
      if (config.closeHintShown !== true) {
        config.closeHintShown = true;
        saveDesktopConfig(configPath(), config);
        // Not attached to the window: a sheet on a hidden window brings it back on screen on macOS.
        void dialog.showMessageBox({
          type: "info",
          title: "BadBot",
          message:
            process.platform === "darwin"
              ? "BadBot 仍在菜单栏中运行，可从菜单栏重新打开。"
              : "BadBot 仍在托盘中运行，可从托盘菜单重新打开。",
        });
      }
    });
    window.once("ready-to-show", () => {
      if (config.launchMinimized !== true || config.mode === undefined) window.show();
    });
    if (process.platform === "darwin" || process.platform === "win32") installTitlebarInset(window);
    installNavigationGuards(window);
    return window;
  }

  ipcMain.on("pibot-desktop-show", showWindow);
  ipcMain.on("pibot-desktop-minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.on("pibot-desktop-toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on("pibot-desktop-close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  ipcMain.handle("pibot-desktop-is-maximized", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() ? win.isMaximized() : false;
  });
  ipcMain.handle("pibot-desktop-settings", desktopSettings);
  ipcMain.handle("pibot-desktop-set-setting", (_event, key: unknown, value: unknown) => {
    if (typeof value !== "boolean") return desktopSettings();
    if (key === "openAtLogin") {
      config.openAtLogin = value;
      app.setLoginItemSettings({ openAtLogin: value });
    } else if (key === "launchMinimized") config.launchMinimized = value;
    else if (key === "closeToTray") config.closeToTray = value;
    else if (key === "notificationsEnabled") config.notificationsEnabled = value;
    else return desktopSettings();
    saveDesktopConfig(configPath(), config);
    refreshTrayMenu();
    return desktopSettings();
  });
  ipcMain.on("pibot-desktop-titlebar", (event, inCard: unknown) => {
    if (process.platform !== "darwin") return;
    BrowserWindow.fromWebContents(event.sender)?.setWindowButtonPosition(inCard === true ? TRAFFIC_LIGHTS_IN_CARD : TRAFFIC_LIGHTS);
  });
  ipcMain.on("pibot-desktop-unread", (_event, count: unknown) => {
    if (typeof count !== "number" || !Number.isFinite(count)) return;
    const unread = Math.max(0, Math.floor(count));
    unreadCount = unread;
    app.setBadgeCount(unread);
    if (process.platform === "darwin") tray?.setTitle(unread > 0 ? String(unread) : "");
    if (process.platform === "win32" && mainWindow !== null && !mainWindow.isDestroyed()) {
      const overlay = unread > 0 ? nativeImage.createFromDataURL("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAE0lEQVQYV2NkYGD4z0AEYBxVSFIAAAoAAQAB2kR8WQAAAABJRU5ErkJggg==") : null;
      mainWindow.setOverlayIcon(overlay, unread > 0 ? String(unread) : "");
    }
    if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.setTitle(unread > 0 ? `BadBot (${unread})` : "BadBot");
  });
  ipcMain.handle("pibot-desktop-notifications-enabled", () => config.notificationsEnabled !== false);

  app.on("second-instance", (_event, commandLine) => {
    showWindow();
    const deepLink = commandLine.find((argument) => argument.startsWith("badbot://"));
    if (deepLink !== undefined) openDeepLink(deepLink);
  });
  if (process.platform === "darwin") {
    app.on("open-url", (event, url) => {
      event.preventDefault();
      openDeepLink(url);
    });
  }
  app.on("activate", showWindow);
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    void quitApp();
  });
  app.on("window-all-closed", () => undefined);

  void app.whenReady().then(async () => {
    app.setName("BadBot");
    app.setAsDefaultProtocolClient("badbot");
    config = loadDesktopConfig(configPath());
    app.setLoginItemSettings({ openAtLogin: config.openAtLogin === true });
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
      let sameOrigin = false;
      try {
        sameOrigin = currentBaseUrl !== null && new URL(webContents.getURL()).origin === new URL(currentBaseUrl).origin;
      } catch {
        sameOrigin = false;
      }
      const mediaTypes = "mediaTypes" in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined;
      const audioOnly = mediaTypes?.length === 1 && mediaTypes[0] === "audio";
      if (permission === "media" && sameOrigin && audioOnly) {
        void allowMicrophone().then(callback);
        return;
      }
      // "Copy" buttons call navigator.clipboard.writeText, which is a permission here (it is silent in a browser tab).
      callback(permission === "notifications" || (permission === "clipboard-sanitized-write" && sameOrigin));
    });
    mainWindow = createWindow();
    // A socket can look open after sleep while the server has long dropped it; the page checks.
    const checkConnection = (): void => mainWindow?.webContents.send("pibot-desktop-resume");
    powerMonitor.on("resume", checkConnection);
    powerMonitor.on("unlock-screen", checkConnection);
    createTray();
    installMenu();
    updaterController.scheduleStartupCheck();
    if (config.mode === "remote" && config.remoteUrl !== undefined && validateRemoteUrl(config.remoteUrl).valid) {
      currentBaseUrl = config.remoteUrl;
      await loadApp(config.remoteUrl);
    } else if (config.mode === "local") {
      await startLocalServer();
    } else {
      await loadChooser();
    }
    refreshTrayMenu();
  });
}
