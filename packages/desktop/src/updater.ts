/** "available": a newer version exists but this build cannot install it in place (see canInstall). */
export type UpdateState = "idle" | "checking" | "available" | "downloading" | "downloaded" | "error";

export interface UpdateSnapshot {
  state: UpdateState;
  version?: string;
  percent?: number;
  error?: string;
}

export interface UpdateCheckResult {
  isUpdateAvailable?: boolean;
  updateInfo: {
    version: string;
  };
}

export interface UpdaterPort {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates(): Promise<UpdateCheckResult | null>;
  downloadUpdate(): Promise<readonly string[]>;
  quitAndInstall(): void;
  on(event: "download-progress", listener: (info: { percent: number }) => void): void;
  on(event: "update-downloaded", listener: (info: { version: string }) => void): void;
}

export interface UpdateControllerOptions {
  enabled: boolean;
  currentVersion: string;
  updater: UpdaterPort;
  /** Whether a downloaded update can replace the running app; when false the menu opens the release page instead. */
  canInstall: () => Promise<boolean>;
  openReleasePage: (version: string) => void;
  onChange: (snapshot: UpdateSnapshot) => void;
  onMessage?: (message: { kind: "info" | "error"; text: string }) => void;
}

export class UpdateController {
  private snapshot: UpdateSnapshot = { state: "idle" };
  private checking = false;
  private downloading = false;
  private installing = false;
  private readonly options: UpdateControllerOptions;

  public constructor(options: UpdateControllerOptions) {
    this.options = options;
    options.updater.autoDownload = false;
    options.updater.autoInstallOnAppQuit = false;
    options.updater.on("download-progress", (info) => {
      if (!this.downloading) return;
      this.setSnapshot({ state: "downloading", percent: Math.max(0, Math.min(100, info.percent)) });
    });
    options.updater.on("update-downloaded", (info) => {
      this.downloading = false;
      this.setSnapshot({ state: "downloaded", version: info.version, percent: 100 });
    });
  }

  public get current(): UpdateSnapshot {
    return this.snapshot;
  }

  public menuLabel(): string {
    switch (this.snapshot.state) {
      case "checking":
        return "正在检查更新…";
      case "available":
        return `下载新版本 ${this.snapshot.version ?? ""}`.trim();
      case "downloading":
        return this.snapshot.percent === undefined ? "正在下载更新…" : `正在下载更新 ${Math.round(this.snapshot.percent)}%`;
      case "downloaded":
        return "重启并更新";
      case "error":
        return "更新失败，重试";
      default:
        return "检查更新";
    }
  }

  public menuEnabled(): boolean {
    return this.options.enabled && !this.checking && !this.downloading && !this.installing;
  }

  public scheduleStartupCheck(delayMs = 12_000): void {
    if (!this.options.enabled) return;
    setTimeout(() => void this.check(false), delayMs);
  }

  public async handleMenu(): Promise<void> {
    if (!this.options.enabled || this.installing) return;
    if (this.snapshot.state === "downloaded") {
      await this.install();
      return;
    }
    if (this.snapshot.state === "available" && this.snapshot.version !== undefined) {
      this.options.openReleasePage(this.snapshot.version);
      return;
    }
    await this.check(true);
  }

  public async check(manual: boolean): Promise<void> {
    if (!this.options.enabled || this.checking || this.downloading || this.installing) return;
    this.checking = true;
    this.setSnapshot({ state: "checking" });
    try {
      const result = await this.options.updater.checkForUpdates();
      const version = result?.updateInfo.version;
      if (version === undefined || result?.isUpdateAvailable === false || version === this.options.currentVersion) {
        this.setSnapshot({ state: "idle" });
        if (manual) this.options.onMessage?.({ kind: "info", text: "已经是最新版本" });
        return;
      }
      if (!(await this.options.canInstall())) {
        this.setSnapshot({ state: "available", version });
        return;
      }
      this.downloading = true;
      this.setSnapshot({ state: "downloading", version, percent: 0 });
      await this.options.updater.downloadUpdate();
      if (this.snapshot.state !== "downloaded") {
        this.downloading = false;
        this.setSnapshot({ state: "downloaded", version, percent: 100 });
      }
    } catch (error: unknown) {
      this.downloading = false;
      const message = error instanceof Error ? error.message : String(error);
      this.setSnapshot({ state: "error", error: message });
      if (manual) this.options.onMessage?.({ kind: "error", text: "检查更新失败，请稍后重试" });
    } finally {
      this.checking = false;
    }
  }

  public async install(prepare: () => Promise<void> = async () => undefined): Promise<void> {
    if (!this.options.enabled || this.snapshot.state !== "downloaded" || this.installing) return;
    this.installing = true;
    try {
      await prepare();
      this.options.updater.quitAndInstall();
    } catch (error: unknown) {
      this.installing = false;
      const message = error instanceof Error ? error.message : String(error);
      this.setSnapshot({ state: "error", error: message });
      this.options.onMessage?.({ kind: "error", text: "安装更新失败，请重试" });
    }
  }

  private setSnapshot(snapshot: UpdateSnapshot): void {
    this.snapshot = snapshot;
    this.options.onChange(snapshot);
  }
}

/**
 * Squirrel.Mac only installs an update signed by the same Developer ID team as the running app, so an unsigned or
 * ad-hoc signed build can download an update but never apply it. Reads `codesign -dv` output.
 */
export function hasDeveloperIdTeam(codesignOutput: string): boolean {
  const team = /^TeamIdentifier=(.+)$/mu.exec(codesignOutput)?.[1]?.trim();
  return team !== undefined && team !== "not set";
}

/** Matches `build.publish` in package.json; electron-builder tags each release `v<version>`. */
export const RELEASES_URL = "https://github.com/xxzworker/badbot/releases";

export function releasePageUrl(version: string): string {
  return `${RELEASES_URL}/tag/v${encodeURIComponent(version)}`;
}
