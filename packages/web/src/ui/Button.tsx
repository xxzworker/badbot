import React, { forwardRef } from "react";
import type { LucideIcon } from "lucide-react";
import { cx } from "./cx.js";
import { Spinner } from "./Spinner.js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-ghost";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: LucideIcon;
  iconRight?: LucideIcon;
  loading?: boolean;
  block?: boolean;
}

/** Text button. Primary is black-on-white (white-on-black in dark); there is one primary per view. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", icon: Icon, iconRight: IconRight, loading = false, block = false, className, children, disabled, type = "button", ...rest },
  ref,
) {
  const iconSize = size === "sm" ? 14 : 16;
  return (
    <button
      ref={ref}
      type={type}
      className={cx("ui-btn", `ui-btn--${variant}`, `ui-btn--${size}`, block && "ui-btn--block", className)}
      disabled={disabled === true || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner size={iconSize} /> : Icon !== undefined ? <Icon size={iconSize} aria-hidden="true" /> : null}
      {children !== undefined && children !== null && <span className="ui-btn__label">{children}</span>}
      {IconRight !== undefined && !loading && <IconRight size={iconSize} aria-hidden="true" />}
    </button>
  );
});

export interface IconButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: LucideIcon;
  /** Accessible name; also used as the tooltip. */
  label: string;
  size?: ButtonSize;
  variant?: "ghost" | "secondary";
  active?: boolean;
  badge?: number | undefined;
}

/** Square icon-only button. Always has an accessible label. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon: Icon, label, size = "md", variant = "ghost", active = false, badge, className, type = "button", title, ...rest },
  ref,
) {
  const iconSize = size === "sm" ? 15 : size === "lg" ? 20 : 17;
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={title ?? label}
      className={cx("ui-icon-btn", `ui-icon-btn--${size}`, `ui-icon-btn--${variant}`, active && "is-active", className)}
      {...rest}
    >
      <Icon size={iconSize} aria-hidden="true" />
      {badge !== undefined && badge > 0 && <span className="ui-icon-btn__badge">{badge > 99 ? "99+" : badge}</span>}
    </button>
  );
});
