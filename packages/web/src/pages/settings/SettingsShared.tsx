import React from "react";
import { AlertTriangle, Monitor, Moon, RotateCw, Sun } from "lucide-react";
import type { ThemePreference, ThinkingLevelSetting } from "@pibot/protocol";
import { Button, EmptyState } from "../../ui/index.js";

export const AVATARS = [
  "🤖", "🧠", "🌱", "🦉", "☕", "🚀", "🎨", "📚",
  "💻", "🐱", "🐶", "⚡", "🔮", "🎯", "🍀", "🍕",
];

export const THINKING_LABELS: Record<ThinkingLevelSetting, string> = {
  off: "关闭（off）",
  low: "低（low）",
  medium: "中（medium）",
  high: "高（high）",
  max: "最高（max）",
};

export interface ContextBudgetPreset {
  tokens: number;
  label: string;
}

export const CONTEXT_BUDGET_PRESETS: ReadonlyArray<ContextBudgetPreset> = [
  { tokens: 32_000, label: "32k" },
  { tokens: 64_000, label: "64k" },
  { tokens: 128_000, label: "128k" },
  { tokens: 256_000, label: "256k" },
  { tokens: 512_000, label: "512k" },
  { tokens: 1_000_000, label: "1M" },
  { tokens: 0, label: "模型完整窗口" },
];

export function formatTokens(tokens: number): string {
  return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${Math.round(tokens / 1000)}k`;
}

export function ErrorNote({ message }: { message: string | null }) {
  return message ? (
    <p className="settings-inline-error" role="alert">
      {message}
    </p>
  ) : null;
}

/**
 * A failed first load. Says what went wrong and offers a retry; a fetch that failed is not an empty
 * list, so pages must not fall through to their "还没有…" state and its create button.
 */
export function SettingsLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="ui-settings-group__body settings-load-error">
      <EmptyState
        icon={AlertTriangle}
        title="加载失败"
        description={message}
        action={
          <Button icon={RotateCw} onClick={onRetry}>
            重试
          </Button>
        }
      />
    </div>
  );
}

export function ThemeCard({
  value,
  selected,
  onClick,
}: {
  value: ThemePreference;
  selected: boolean;
  onClick: () => void;
}) {
  const config = {
    light: { label: "浅色", Icon: Sun },
    dark: { label: "深色", Icon: Moon },
    system: { label: "跟随系统", Icon: Monitor },
  }[value];
  const Icon = config.Icon;
  return (
    <button
      type="button"
      className={`settings-theme-card${selected ? " is-selected" : ""}`}
      onClick={onClick}
      aria-pressed={selected}
    >
      <span
        className={`settings-theme-preview settings-theme-preview--${value}`}
        aria-hidden="true"
      >
        <span />
      </span>
      <span className="settings-theme-label">
        <Icon size={14} aria-hidden="true" />
        {config.label}
      </span>
    </button>
  );
}
