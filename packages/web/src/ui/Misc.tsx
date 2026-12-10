import React from "react";
import type { LucideIcon } from "lucide-react";
import { cx } from "./cx.js";

export type Tone = "neutral" | "success" | "warning" | "danger" | "info" | "accent";

export const Badge: React.FC<{ tone?: Tone; dot?: boolean; className?: string; children: React.ReactNode }> = ({
  tone = "neutral",
  dot = false,
  className,
  children,
}) => (
  <span className={cx("ui-badge", `ui-badge--${tone}`, className)}>
    {dot && <span className="ui-badge__dot" aria-hidden="true" />}
    {children}
  </span>
);

export const EmptyState: React.FC<{
  icon?: LucideIcon;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
}> = ({ icon: Icon, title, description, action, compact = false }) => (
  <div className={cx("ui-empty", compact && "ui-empty--compact")}>
    {Icon !== undefined && (
      <span className="ui-empty__icon" aria-hidden="true">
        <Icon size={compact ? 18 : 22} />
      </span>
    )}
    <p className="ui-empty__title">{title}</p>
    {description !== undefined && <p className="ui-empty__desc">{description}</p>}
    {action !== undefined && <div className="ui-empty__action">{action}</div>}
  </div>
);

export const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => <kbd className="ui-kbd">{children}</kbd>;

/** Emoji or initial in a neutral circle. */
export const Avatar: React.FC<{ emoji?: string | undefined; name?: string; size?: number; className?: string }> = ({
  emoji,
  name,
  size = 32,
  className,
}) => {
  const content = emoji !== undefined && emoji !== "" ? emoji : (name ?? "?").trim().slice(0, 1).toUpperCase();
  return (
    <span
      className={cx("ui-avatar", className)}
      style={{ width: size, height: size, fontSize: Math.round(size * (emoji !== undefined && emoji !== "" ? 0.55 : 0.42)) }}
      aria-hidden="true"
    >
      {content}
    </span>
  );
};
