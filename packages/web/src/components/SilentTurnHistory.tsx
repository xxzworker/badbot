import React from "react";
import { History, ChevronDown } from "lucide-react";
import type { SilentTurnItem } from "../types.js";
import { formatTime } from "../utils/format.js";
import { cx } from "../ui/index.js";

function formatSeconds(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 60) return `${String(total)}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${String(minutes)}m` : `${String(minutes)}m${String(seconds).padStart(2, "0")}s`;
}

/** "定时检查 · 3 个工具 · 42s"; events from older servers carry no summary and read "定时检查：正常". */
export function silentTurnLine(item: SilentTurnItem): string {
  const label = item.reason === "wakeup" ? "定时检查" : "后台任务";
  const summary = item.summary;
  if (summary === undefined) return `${label}：正常`;
  return [label, ...(summary.tools > 0 ? [`${String(summary.tools)} 个工具`] : []), formatSeconds(summary.durationMs)].join(" · ");
}

interface SilentTurnHistoryProps {
  items: SilentTurnItem[];
  isOpen: boolean;
  onToggle: () => void;
}

export const SilentTurnHistory: React.FC<SilentTurnHistoryProps> = ({
  items,
  isOpen,
  onToggle,
}) => {
  if (items.length === 0) return null;

  return (
    <div className="silent-turns-panel">
      <button
        type="button"
        className="silent-turns-header"
        onClick={onToggle}
        aria-expanded={isOpen}
      >
        <span className="silent-turns-title">
          <History size={14} className="silent-turns-icon" aria-hidden="true" />
          <span>后台巡检</span>
          <span className="silent-turns-count">{items.length} 次</span>
        </span>
        <ChevronDown
          size={14}
          className={cx("silent-turns-chevron", isOpen && "is-open")}
          aria-hidden="true"
        />
      </button>

      {isOpen && (
        <div className="silent-turns-list">
          {items.map((item, idx) => (
            <div
              key={idx}
              className="silent-turn-line"
              title={item.summary?.lastTool === undefined ? undefined : `最后调用：${item.summary.lastTool}`}
            >
              <span className="silent-turn-bullet">•</span>
              <span className="silent-turn-time">{formatTime(item.at)}</span>
              <span className="silent-turn-label">{silentTurnLine(item)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
