import React from "react";
import type { LucideIcon } from "lucide-react";
import { cx } from "./cx.js";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: LucideIcon;
}

export interface SegmentedProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  label: string;
  size?: "sm" | "md";
}

/** Single-choice pill group (radiogroup semantics). */
export function Segmented<T extends string>({ options, value, onChange, label, size = "md" }: SegmentedProps<T>): React.ReactElement {
  return (
    <div className={cx("ui-segmented", `ui-segmented--${size}`)} role="radiogroup" aria-label={label}>
      {options.map((option) => {
        const Icon = option.icon;
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            className={cx("ui-segmented__item", active && "is-active")}
            onClick={() => onChange(option.value)}
          >
            {Icon !== undefined && <Icon size={14} aria-hidden="true" />}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
