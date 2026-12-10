import React, { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import type { ConnectionStatus } from "../types.js";

interface ConnectionBannerProps {
  status: ConnectionStatus;
  onRetry?: () => void;
}

const RECONNECTING_GRACE_MS = 4000;
const DISCONNECTED_GRACE_MS = 1500;

export const ConnectionBanner: React.FC<ConnectionBannerProps> = ({ status, onRetry }) => {
  // A dropped socket usually reconnects within a few seconds (mobile tab resumed from the
  // background, network handoff, server restart). Flashing a banner for that reads as "we
  // are offline" when nothing is wrong, so only admit the connection is gone once it has
  // stayed down for a while. The grace period only counts while the page is visible: coming
  // back to a tab (or restoring it from bfcache) hides any stale banner and starts a fresh
  // wait, so a socket that died in the background can reconnect silently.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (status === "connected" || status === "connecting") {
      setVisible(false);
      return;
    }
    const delay = status === "disconnected" ? DISCONNECTED_GRACE_MS : RECONNECTING_GRACE_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let generation = 0;
    const clear = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const hide = () => {
      generation += 1;
      clear();
      setVisible(false);
    };
    const arm = () => {
      hide();
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const started = generation;
      timer = setTimeout(() => {
        timer = null;
        if (started !== generation) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        setVisible(true);
      }, delay);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") arm();
      else hide();
    };
    arm();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    if (typeof window !== "undefined") window.addEventListener("pageshow", arm);
    return () => {
      clear();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      if (typeof window !== "undefined") window.removeEventListener("pageshow", arm);
    };
  }, [status]);

  if (!visible) return null;

  return (
    <div className="connection-banner" role="status" aria-live="polite">
      <AlertCircle size={15} className="connection-icon" aria-hidden="true" />
      <span className="connection-text">
        {status === "reconnecting" ? "连接已断开，正在尝试重新连接…" : "服务器连接已关闭"}
      </span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="connection-retry-btn"
          aria-label="立即重试连接"
        >
          立即重试
        </button>
      )}
    </div>
  );
};
