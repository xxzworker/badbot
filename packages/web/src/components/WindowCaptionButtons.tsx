import React, { useEffect, useState } from "react";
import { Minus, Square, Copy, X } from "lucide-react";

/**
 * Windows caption buttons (minimize, maximize/restore, close).
 * Rendered in HTML on Windows when titleBarStyle is hidden, so that buttons have transparent backgrounds,
 * smooth hover states matching the active theme, and don't introduce a harsh separate titlebar strip.
 * Reimplemented from the frameless caption button pattern in OpenMausBot (WindowCaptionButtons.tsx).
 */
export const WindowCaptionButtons: React.FC = () => {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || window.pibotDesktop?.platform !== "win32") return;
    const desktop = window.pibotDesktop;
    let alive = true;
    if (desktop.isMaximized) {
      void desktop.isMaximized().then((isMax) => {
        if (alive) setMaximized(Boolean(isMax));
      });
    }
    const unsubscribe = desktop.onMaximizedChange?.((isMax) => {
      if (alive) setMaximized(isMax);
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  if (typeof window === "undefined" || window.pibotDesktop?.platform !== "win32") {
    return null;
  }

  const handleMinimize = (): void => {
    window.pibotDesktop?.minimize?.();
  };

  const handleToggleMaximize = (): void => {
    window.pibotDesktop?.toggleMaximize?.();
  };

  const handleClose = (): void => {
    window.pibotDesktop?.close?.();
  };

  return (
    <div
      className="window-caption-buttons"
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      aria-label="窗口控制"
    >
      <button
        type="button"
        className="window-caption-btn"
        aria-label="最小化"
        title="最小化"
        onClick={handleMinimize}
      >
        <Minus size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="window-caption-btn"
        aria-label={maximized ? "向下还原" : "最大化"}
        title={maximized ? "向下还原" : "最大化"}
        onClick={handleToggleMaximize}
      >
        {maximized ? (
          <Copy size={11} aria-hidden="true" />
        ) : (
          <Square size={12} aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        className="window-caption-btn window-caption-btn-close"
        aria-label="关闭"
        title="关闭"
        onClick={handleClose}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
};
