import React, { useEffect, useState } from "react";
import type { PlanItem } from "@pibot/protocol";
import { ListTodo, ChevronDown, CheckCircle2, CircleDot, Circle, MinusCircle, X } from "lucide-react";
import { IconButton, cx } from "../ui/index.js";
import { useDisplayMode } from "../utils/displayMode.js";

interface PlanCardProps {
  items: PlanItem[] | null;
}

/** The plan the user closed; it shows again as soon as the bot changes the plan. */
const DISMISSED_KEY = "pibot.planDismissed";

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(signature: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, signature);
  } catch {
    // Private mode / storage full: closing just does not survive a refresh.
  }
}

/** How long the card takes to fold away; matches .pinned-plan-shell in chat.css. */
const EXIT_MS = 240;

export const PlanCard: React.FC<PlanCardProps> = ({ items: liveItems }) => {
  const [displayMode] = useDisplayMode();
  const [collapsed, setCollapsed] = useState(true);
  const [dismissed, setDismissed] = useState(readDismissed);

  const liveSignature = liveItems && liveItems.length >= 3 ? JSON.stringify(liveItems) : null;
  const live = liveSignature !== null && liveSignature !== dismissed ? liveItems : null;
  // When the plan closes (finished, stale or dismissed) keep the last items for one short fold
  // so the composer area shrinks smoothly instead of the message list jumping by the card height.
  const [held, setHeld] = useState<PlanItem[] | null>(live);
  const liveKey = live ? liveSignature : null;
  useEffect(() => {
    if (liveKey !== null) {
      setHeld(JSON.parse(liveKey) as PlanItem[]);
      return;
    }
    const timer = window.setTimeout(() => setHeld(null), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [liveKey]);

  const items = live ?? held;
  if (!items) return null;
  const isLeaving = live === null;

  const doneCount = items.filter((i) => i.status === "completed").length;
  const totalCount = items.length;
  const signature = JSON.stringify(items);
  const dismiss = (): void => {
    writeDismissed(signature);
    setDismissed(signature);
  };

  const activeItem =
    items.find((i) => i.status === "in_progress") ??
    items.find((i) => i.status === "pending") ??
    items[0];
  const activeStepText = activeItem?.text ?? "";

  // Debug mode is explicitly preserved as-is per prompt constraint
  if (displayMode === "debug") {
    return (
      <div className={cx("pinned-plan-shell", isLeaving && "is-leaving")} aria-hidden={isLeaving || undefined}>
        <div className="pinned-plan-clip">
          <div className={cx("pinned-plan-card", collapsed && "is-collapsed")}>
            <div className="pinned-plan-head">
              <button
                type="button"
                className="pinned-plan-bar"
                onClick={() => setCollapsed(!collapsed)}
                aria-expanded={!collapsed}
                aria-label="切换执行计划展开状态"
              >
                <div className="pinned-plan-left">
                  <ListTodo size={14} className="pinned-plan-icon" aria-hidden="true" />
                  <span className="pinned-plan-count">计划 {doneCount}/{totalCount}</span>
                  <span className="pinned-plan-summary">{activeStepText}</span>
                </div>
                <div className="pinned-plan-right">
                  <ChevronDown
                    size={14}
                    className={cx("pinned-plan-chevron", !collapsed && "is-open")}
                    aria-hidden="true"
                  />
                </div>
              </button>
              <IconButton icon={X} label="关闭计划" size="sm" className="pinned-plan-close" onClick={dismiss} />
            </div>

            {!collapsed && (
              <ul className="pinned-plan-items" role="list" aria-label="执行计划步骤列表">
                {items.map((item, idx) => {
                  const isCompleted = item.status === "completed";
                  const isInProgress = item.status === "in_progress";
                  const isCancelled = item.status === "cancelled";
                  const statusLabel = isCompleted
                    ? "已完成"
                    : isInProgress
                      ? "进行中"
                      : isCancelled
                        ? "已取消"
                        : "未开始";

                  return (
                    <li
                      key={item.id}
                      className={cx("pinned-plan-item", `status-${item.status}`)}
                      aria-label={`步骤 ${idx + 1}: ${item.text} (${statusLabel})`}
                    >
                      {isCompleted ? (
                        <CheckCircle2 size={14} className="step-icon is-done" aria-hidden="true" />
                      ) : isInProgress ? (
                        <CircleDot size={14} className="step-icon is-in-progress" aria-hidden="true" />
                      ) : isCancelled ? (
                        <MinusCircle size={14} className="step-icon is-cancelled" aria-hidden="true" />
                      ) : (
                        <Circle size={14} className="step-icon is-pending" aria-hidden="true" />
                      )}
                      <span className={cx("step-text", isCompleted && "is-done", isCancelled && "is-cancelled")}>
                        {item.text}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Non-debug mode: standardized TaskProgressCard styling
  const percentage = Math.round((doneCount / totalCount) * 100);

  return (
    <div className={cx("pinned-plan-shell", isLeaving && "is-leaving")} aria-hidden={isLeaving || undefined}>
      <div className="pinned-plan-clip">
        <div className={cx("pinned-plan-card", "bot-task-card", collapsed && "is-collapsed")}>
          <div className="pinned-plan-head">
            <button
              type="button"
              className="pinned-plan-bar"
              onClick={() => setCollapsed(!collapsed)}
              aria-expanded={!collapsed}
              aria-label="切换执行计划展开状态"
            >
              <div className="pinned-plan-left">
                <ListTodo size={14} className="pinned-plan-icon" aria-hidden="true" />
                <span className="pinned-plan-count">计划 {doneCount}/{totalCount}</span>
                <span className="pinned-plan-summary">{activeStepText}</span>
              </div>
              <div className="pinned-plan-right">
                <ChevronDown
                  size={14}
                  className={cx("pinned-plan-chevron", !collapsed && "is-open")}
                  aria-hidden="true"
                />
              </div>
            </button>
            <IconButton icon={X} label="关闭计划" size="sm" className="pinned-plan-close" onClick={dismiss} />
          </div>

          <div
            className="bot-progress-track pinned-plan-progress"
            role="progressbar"
            aria-label="执行计划进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percentage}
          >
            <span style={{ width: `${percentage}%` }} />
          </div>

          {!collapsed && (
            <ul className="pinned-plan-items" role="list" aria-label="执行计划步骤列表">
              {items.map((item, idx) => {
                const isCompleted = item.status === "completed";
                const isInProgress = item.status === "in_progress";
                const isCancelled = item.status === "cancelled";
                const statusLabel = isCompleted
                  ? "已完成"
                  : isInProgress
                    ? "进行中"
                    : isCancelled
                      ? "已取消"
                      : "未开始";

                return (
                  <li
                    key={item.id}
                    className={cx("pinned-plan-item", `status-${item.status}`)}
                    aria-label={`步骤 ${idx + 1}: ${item.text} (${statusLabel})`}
                  >
                    <span className={cx("bot-task-dot", `is-${item.status}`)} aria-hidden="true" />
                    <span className={cx("step-text", isCompleted && "is-done", isCancelled && "is-cancelled")}>
                      {item.text}
                    </span>
                    <span className="step-status-tag">{statusLabel}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};
