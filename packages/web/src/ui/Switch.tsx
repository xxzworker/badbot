import React from "react";
import { cx } from "./cx.js";

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name when there is no visible <label htmlFor>. */
  label?: string;
  id?: string;
  disabled?: boolean;
}

export const Switch: React.FC<SwitchProps> = ({ checked, onChange, label, id, disabled = false }) => (
  <button
    type="button"
    role="switch"
    id={id}
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    className={cx("ui-switch", checked && "is-on")}
    onClick={() => onChange(!checked)}
  >
    <span className="ui-switch__thumb" />
  </button>
);
