import React from "react";

export const Spinner: React.FC<{ size?: number; label?: string }> = ({ size = 16, label }) => (
  <span
    className="ui-spinner"
    style={{ width: size, height: size }}
    role={label !== undefined ? "status" : undefined}
    aria-label={label}
    aria-hidden={label === undefined ? true : undefined}
  >
    <svg
      className="ui-spinner__svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
    >
      <circle className="ui-spinner__track" cx="12" cy="12" r="9" strokeWidth="2.5" />
      <circle
        className="ui-spinner__arc"
        cx="12"
        cy="12"
        r="9"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray="40 20"
      />
    </svg>
  </span>
);
