import React, { useRef, useState, useEffect } from "react";
import type { ContextUsageView, TurnState } from "@pibot/protocol";
import { Minimize2 } from "lucide-react";
import { Button, useConfirm } from "../ui/index.js";

interface ContextRingProps {
  context?: ContextUsageView | undefined;
  botState: TurnState;
  onCompact: () => void;
}

export const ContextRing: React.FC<ContextRingProps> = ({
  context,
  botState,
  onCompact,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirm = useConfirm();

  const percent = context?.percent ?? null;
  const percentLabel =
    percent === null ? null : percent > 0 && percent < 1 ? "<1" : String(Math.round(percent));
  const tokens = context?.tokens ?? null;
  const contextWindow = context?.contextWindow ?? 128000;

  const tokensStr =
    tokens !== null
      ? tokens >= 1000
        ? `${Math.round(tokens / 1000)}k`
        : String(tokens)
      : null;
  const windowStr =
    contextWindow >= 1000 ? `${Math.round(contextWindow / 1000)}k` : String(contextWindow);

  const tooltipText =
    percent !== null && tokensStr !== null
      ? `上下文 ${percentLabel ?? "--"}% · ${tokensStr} / ${windowStr} tokens`
      : `上下文窗口 ${windowStr} tokens`;

  let strokeColor = "var(--success)";
  let textColor = "var(--success-ink)";
  if (percent !== null) {
    if (percent >= 90) {
      strokeColor = "var(--danger)";
      textColor = "var(--danger-ink)";
    } else if (percent >= 70) {
      strokeColor = "var(--warning)";
      textColor = "var(--warning-ink)";
    }
  }

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const validPercent = Math.min(100, Math.max(0, percent ?? 0));
  const strokeDashoffset = circumference - (circumference * validPercent) / 100;

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && menuOpen) {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    if (menuOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  const handleCompactClick = async () => {
    setMenuOpen(false);
    if (botState !== "idle") return;
    const ok = await confirm({
      title: "压缩上下文",
      description: "助手将对较早的历史对话生成摘要，以释放模型上下文空间。",
      confirmLabel: "压缩上下文",
      cancelLabel: "取消",
    });
    if (ok) {
      onCompact();
      triggerRef.current?.focus();
    }
  };

  return (
    <div className="context-ring-wrapper" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="context-ring-btn"
        onClick={() => setMenuOpen(!menuOpen)}
        title={`${tooltipText} (点击管理)`}
        aria-label={tooltipText}
        aria-expanded={menuOpen}
        aria-haspopup="dialog"
      >
        <svg
          className="context-ring-svg"
          width="20"
          height="20"
          viewBox="0 0 20 20"
          aria-hidden="true"
        >
          <circle
            cx="10"
            cy="10"
            r={radius}
            fill="none"
            stroke="var(--line-strong)"
            strokeWidth="2.2"
          />
          <circle
            cx="10"
            cy="10"
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2.2"
            strokeDasharray={circumference}
            strokeDashoffset={strokeDashoffset}
            strokeLinecap="round"
            transform="rotate(-90 10 10)"
          />
        </svg>
        <span className="context-ring-percent">
          {percentLabel !== null ? `${percentLabel}%` : "--"}
        </span>
      </button>

      {menuOpen && (
        <div
          className="context-menu-popover"
          role="dialog"
          aria-label="模型上下文管理"
        >
          <div className="context-menu-header">
            <span className="context-menu-title">模型上下文占用</span>
            <span className="context-menu-val" style={{ color: textColor }}>
              {percent !== null ? `${percentLabel}%` : "计算中"}
            </span>
          </div>

          <div className="context-menu-desc">
            {tokensStr !== null ? `${tokensStr} / ${windowStr}` : `窗口上限 ${windowStr}`} tokens
          </div>

          <div className="context-menu-track" aria-hidden="true">
            <div
              className="context-menu-fill"
              style={{
                width: `${percent ?? 0}%`,
                backgroundColor: strokeColor,
              }}
            />
          </div>

          <Button
            variant="secondary"
            size="sm"
            block
            icon={Minimize2}
            onClick={handleCompactClick}
            disabled={botState !== "idle"}
            title={botState !== "idle" ? "运行中暂不可压缩" : "压缩上下文历史"}
          >
            压缩上下文 {botState !== "idle" ? "(运行中)" : ""}
          </Button>
        </div>
      )}
    </div>
  );
};
