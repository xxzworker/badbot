// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { deviceLabel } from "./GeneralSettingsPage.js";
import { isDesktopLocalMode } from "./DataSettingsPage.js";

const originalUserAgent = navigator.userAgent;
const originalDesktopBridge = window.pibotDesktop;

function setUserAgent(value: string): void {
  Object.defineProperty(navigator, "userAgent", { configurable: true, value });
}

afterEach(() => {
  setUserAgent(originalUserAgent);
  Object.defineProperty(window, "pibotDesktop", { configurable: true, value: originalDesktopBridge });
});

describe("web settings copy", () => {
  it("labels an Electron device as the BadBot desktop app", () => {
    setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Electron/35.0.0 Safari/537.36");
    Object.defineProperty(window, "pibotDesktop", { configurable: true, value: undefined });

    expect(deviceLabel()).toBe("BadBot 桌面版 · macOS");
  });

  it("keeps browser device labels unchanged", () => {
    setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36");
    Object.defineProperty(window, "pibotDesktop", { configurable: true, value: undefined });

    expect(deviceLabel()).toBe("Mac · Chrome");
  });

  it("recognizes the desktop bridge on a local server", () => {
    Object.defineProperty(window, "pibotDesktop", { configurable: true, value: { isDesktop: true } });

    expect(isDesktopLocalMode()).toBe(true);
  });
});
