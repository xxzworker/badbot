import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { hasDeveloperIdTeam, RELEASES_URL, releasePageUrl, UpdateController, type UpdateCheckResult, type UpdaterPort } from "./updater.js";

function fakeUpdater(): UpdaterPort & { emitProgress(percent: number): void; emitDownloaded(version: string): void } {
  const listeners = {
    progress: (_info: { percent: number }): void => undefined,
    downloaded: (_info: { version: string }): void => undefined,
  };
  const updater: UpdaterPort & { emitProgress(percent: number): void; emitDownloaded(version: string): void } = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    checkForUpdates: vi.fn<() => Promise<UpdateCheckResult | null>>(),
    downloadUpdate: vi.fn<() => Promise<readonly string[]>>().mockResolvedValue([]),
    quitAndInstall: vi.fn(),
    on(event, listener) {
      if (event === "download-progress") listeners.progress = listener;
      else listeners.downloaded = listener;
    },
    emitProgress(percent) {
      listeners.progress({ percent });
    },
    emitDownloaded(version) {
      listeners.downloaded({ version });
    },
  };
  return updater;
}

describe("desktop updater", () => {
  it("disables automatic download and reports no update", async () => {
    const updater = fakeUpdater();
    updater.checkForUpdates = vi.fn().mockResolvedValue(null);
    const messages: string[] = [];
    const controller = new UpdateController({ canInstall: async () => true, openReleasePage: () => undefined, enabled: true, currentVersion: "1.0.0", updater, onChange: () => undefined, onMessage: (message) => messages.push(message.text) });
    await controller.check(true);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(messages).toEqual(["已经是最新版本"]);
    expect(controller.current.state).toBe("idle");
  });

  it("downloads once, tracks progress, and installs only after preparation", async () => {
    const updater = fakeUpdater();
    updater.checkForUpdates = vi.fn().mockResolvedValue({ updateInfo: { version: "1.1.0" } });
    const states: string[] = [];
    const controller = new UpdateController({ canInstall: async () => true, openReleasePage: () => undefined, enabled: true, currentVersion: "1.0.0", updater, onChange: (snapshot) => states.push(snapshot.state) });
    await controller.check(true);
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(controller.current.state).toBe("downloaded");
    expect(controller.menuLabel()).toBe("重启并更新");
    let prepared = false;
    await controller.install(async () => {
      prepared = true;
    });
    expect(prepared).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(states).toEqual(["checking", "downloading", "downloaded"]);
  });

  it("does not install twice or let a failed prepare lose the update", async () => {
    const updater = fakeUpdater();
    updater.checkForUpdates = vi.fn().mockResolvedValue({ updateInfo: { version: "1.1.0" } });
    const messages: string[] = [];
    const controller = new UpdateController({ canInstall: async () => true, openReleasePage: () => undefined, enabled: true, currentVersion: "1.0.0", updater, onChange: () => undefined, onMessage: (message) => messages.push(message.text) });
    await controller.check(true);
    await controller.install(async () => {
      throw new Error("server still running");
    });
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(controller.current.state).toBe("error");
    expect(messages).toEqual(["安装更新失败，请重试"]);
  });

  it("ignores all update activity when disabled", async () => {
    const updater = fakeUpdater();
    const controller = new UpdateController({ canInstall: async () => true, openReleasePage: () => undefined, enabled: false, currentVersion: "1.0.0", updater, onChange: () => undefined });
    controller.scheduleStartupCheck(0);
    await controller.check(true);
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    expect(controller.menuEnabled()).toBe(false);
  });

  it("ignores a release that is not newer", async () => {
    const updater = fakeUpdater();
    updater.checkForUpdates = vi.fn().mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: "0.9.0" } });
    const controller = new UpdateController({ canInstall: async () => true, openReleasePage: () => undefined, enabled: true, currentVersion: "1.0.0", updater, onChange: () => undefined });
    await controller.check(false);
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(controller.current.state).toBe("idle");
  });

  it("offers the release page instead of downloading when the build cannot install updates", async () => {
    const updater = fakeUpdater();
    updater.checkForUpdates = vi.fn().mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: "1.1.0" } });
    const opened: string[] = [];
    const controller = new UpdateController({
      canInstall: async () => false,
      openReleasePage: (version) => opened.push(version),
      enabled: true,
      currentVersion: "1.0.0",
      updater,
      onChange: () => undefined,
    });
    await controller.check(false);
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(controller.current).toEqual({ state: "available", version: "1.1.0" });
    expect(controller.menuLabel()).toBe("下载新版本 1.1.0");
    await controller.handleMenu();
    await controller.install();
    expect(opened).toEqual(["1.1.0"]);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });
});

describe("macOS signature check", () => {
  it("allows in-place updates only for a Developer ID signed app", () => {
    expect(hasDeveloperIdTeam("Executable=/Applications/BadBot.app/Contents/MacOS/BadBot\nSignature=adhoc\nTeamIdentifier=not set\n")).toBe(false);
    expect(hasDeveloperIdTeam("/Applications/BadBot.app: code object is not signed at all\n")).toBe(false);
    expect(hasDeveloperIdTeam("Authority=Developer ID Application: Someone (AB12CD34EF)\nTeamIdentifier=AB12CD34EF\n")).toBe(true);
  });
});

describe("release page", () => {
  it("points at the repository electron-builder publishes to", () => {
    const publish = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { build: { publish: { owner: string; repo: string } } }).build.publish;
    expect(RELEASES_URL).toBe(`https://github.com/${publish.owner}/${publish.repo}/releases`);
    expect(releasePageUrl("1.1.0")).toBe(`${RELEASES_URL}/tag/v1.1.0`);
  });
});
