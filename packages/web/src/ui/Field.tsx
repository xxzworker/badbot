import React, { forwardRef, useId } from "react";
import { ChevronDown } from "lucide-react";
import { cx } from "./cx.js";

export interface FieldProps {
  label: React.ReactNode;
  /** Shown under the control in muted text. */
  hint?: React.ReactNode;
  /** Replaces the hint and marks the control invalid. */
  error?: React.ReactNode;
  /** Right side of the label row, e.g. a character counter. */
  aside?: React.ReactNode;
  className?: string;
  /** Receives the generated id; pass it to the control so the label is associated. */
  children: (id: string, describedBy: string | undefined) => React.ReactNode;
}

/** Label + control + hint/error, stacked with consistent spacing. */
export const Field: React.FC<FieldProps> = ({ label, hint, error, aside, className, children }) => {
  const id = useId();
  const noteId = `${id}-note`;
  const hasNote = error !== undefined || hint !== undefined;
  return (
    <div className={cx("ui-field", error !== undefined && "is-invalid", className)}>
      <div className="ui-field__top">
        <label className="ui-field__label" htmlFor={id}>
          {label}
        </label>
        {aside !== undefined && <span className="ui-field__aside">{aside}</span>}
      </div>
      {children(id, hasNote ? noteId : undefined)}
      {error !== undefined ? (
        <p id={noteId} className="ui-field__error" role="alert">
          {error}
        </p>
      ) : hint !== undefined ? (
        <p id={noteId} className="ui-field__hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
};

export const TextInput = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function TextInput(
  { className, ...rest },
  ref,
) {
  return <input ref={ref} className={cx("ui-input", className)} {...rest} />;
});

export const TextArea = forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function TextArea({ className, ...rest }, ref) {
    return <textarea ref={ref} className={cx("ui-input", "ui-textarea", className)} {...rest} />;
  },
);

export const Select = forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...rest },
  ref,
) {
  return (
    <span className={cx("ui-select", className)}>
      <select ref={ref} className="ui-input ui-select__native" {...rest}>
        {children}
      </select>
      <ChevronDown size={15} className="ui-select__chevron" aria-hidden="true" />
    </span>
  );
});
