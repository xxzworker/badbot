// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WindowCaptionButtons } from "./WindowCaptionButtons.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("WindowCaptionButtons", () => {
  const originalDesktop = window.pibotDesktop;

  afterEach(() => {
    if (originalDesktop !== undefined) {
      window.pibotDesktop = originalDesktop;
    } else {
      delete window.pibotDesktop;
    }
  });

  it("returns null in web browser environment", () => {
    delete window.pibotDesktop;
    const html = renderToStaticMarkup(<WindowCaptionButtons />);
    expect(html).toBe("");
  });

  it("returns null on macOS desktop environment", () => {
    window.pibotDesktop = {
      isDesktop: true,
      platform: "darwin",
      setUnread: vi.fn(),
      notificationsEnabled: vi.fn().mockResolvedValue(true),
      show: vi.fn(),
      settings: vi.fn().mockResolvedValue({} as never),
      setSetting: vi.fn().mockResolvedValue({} as never),
      onNavigate: vi.fn().mockReturnValue(() => {}),
      onResume: vi.fn().mockReturnValue(() => {}),
    };
    const html = renderToStaticMarkup(<WindowCaptionButtons />);
    expect(html).toBe("");
  });

  it("renders 3 caption buttons on Windows desktop", () => {
    window.pibotDesktop = {
      isDesktop: true,
      platform: "win32",
      setUnread: vi.fn(),
      notificationsEnabled: vi.fn().mockResolvedValue(true),
      show: vi.fn(),
      settings: vi.fn().mockResolvedValue({} as never),
      setSetting: vi.fn().mockResolvedValue({} as never),
      onNavigate: vi.fn().mockReturnValue(() => {}),
      onResume: vi.fn().mockReturnValue(() => {}),
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      close: vi.fn(),
    };
    const html = renderToStaticMarkup(<WindowCaptionButtons />);
    expect(html).toContain("window-caption-buttons");
    expect(html).toContain('aria-label="最小化"');
    expect(html).toContain('aria-label="最大化"');
    expect(html).toContain('aria-label="关闭"');
    expect(html).toContain("window-caption-btn-close");
  });

  it("handles button clicks and invokes desktop window controls", async () => {
    const minimize = vi.fn();
    const toggleMaximize = vi.fn();
    const close = vi.fn();
    let changeCallback: ((maximized: boolean) => void) | undefined;

    window.pibotDesktop = {
      isDesktop: true,
      platform: "win32",
      setUnread: vi.fn(),
      notificationsEnabled: vi.fn().mockResolvedValue(true),
      show: vi.fn(),
      settings: vi.fn().mockResolvedValue({} as never),
      setSetting: vi.fn().mockResolvedValue({} as never),
      onNavigate: vi.fn().mockReturnValue(() => {}),
      onResume: vi.fn().mockReturnValue(() => {}),
      minimize,
      toggleMaximize,
      close,
      isMaximized: vi.fn().mockResolvedValue(false),
      onMaximizedChange: vi.fn().mockImplementation((cb: (m: boolean) => void) => {
        changeCallback = cb;
        return () => {};
      }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(<WindowCaptionButtons />);
      });

      const buttons = container.querySelectorAll<HTMLButtonElement>("button");
      expect(buttons.length).toBe(3);

      act(() => buttons[0]?.click());
      expect(minimize).toHaveBeenCalledTimes(1);

      act(() => buttons[1]?.click());
      expect(toggleMaximize).toHaveBeenCalledTimes(1);

      act(() => buttons[2]?.click());
      expect(close).toHaveBeenCalledTimes(1);

      // Verify maximized state change updates label
      expect(buttons[1]?.getAttribute("aria-label")).toBe("最大化");
      act(() => {
        changeCallback?.(true);
      });
      expect(buttons[1]?.getAttribute("aria-label")).toBe("向下还原");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
