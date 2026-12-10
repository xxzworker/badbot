import React from "react";
import { ChevronDown } from "lucide-react";
import { cx } from "./cx.js";

/** Page header inside the settings content column. */
export const SettingsHeader: React.FC<{ title: string; description?: React.ReactNode; actions?: React.ReactNode }> = ({
  title,
  description,
  actions,
}) => (
  <header className="ui-settings-header">
    <div>
      <h1 className="ui-settings-header__title">{title}</h1>
      {description !== undefined && <p className="ui-settings-header__desc">{description}</p>}
    </div>
    {actions !== undefined && <div className="ui-settings-header__actions">{actions}</div>}
  </header>
);

const MOBILE_QUERY = "(max-width: 768px)";

function useIsMobile(): boolean {
  const [mobile, setMobile] = React.useState(
    () => typeof window !== "undefined" && window.matchMedia?.(MOBILE_QUERY).matches === true,
  );
  React.useEffect(() => {
    const mql = window.matchMedia?.(MOBILE_QUERY);
    if (!mql) return;
    const onChange = () => setMobile(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

/**
 * A titled block of rows; rows are separated by hairlines.
 * On phones a titled group folds into an accordion so a long page reads as a short list of
 * sections; the first titled group of a page starts open. The body stays mounted while folded,
 * so drafts and fetched data survive.
 */
export const SettingsGroup: React.FC<{
  title?: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
  /** Mobile only: initial open state when `collapsible` is enabled. */
  defaultOpen?: boolean;
  /** Opt in to folding into an accordion on mobile. */
  collapsible?: boolean;
  children: React.ReactNode;
}> = ({ title, description, actions, className, defaultOpen, collapsible = false, children }) => {
  const isMobile = useIsMobile();
  const ref = React.useRef<HTMLElement>(null);
  const [open, setOpen] = React.useState<boolean>(defaultOpen ?? true);
  const decided = React.useRef(defaultOpen !== undefined);
  const foldable = isMobile && collapsible && title !== undefined;

  // Decide once, on the first mobile render, whether this group is the page's first titled one.
  React.useLayoutEffect(() => {
    if (!foldable || decided.current) return;
    decided.current = true;
    let prev = ref.current?.previousElementSibling ?? null;
    while (prev !== null) {
      if (prev.classList.contains("ui-settings-group--titled")) {
        setOpen(false);
        return;
      }
      prev = prev.previousElementSibling;
    }
  }, [foldable]);

  const expanded = !foldable || open;
  const bodyId = React.useId();

  return (
    <section
      ref={ref}
      className={cx(
        "ui-settings-group",
        title !== undefined && "ui-settings-group--titled",
        foldable && "ui-settings-group--foldable",
        foldable && !open && "is-collapsed",
        className,
      )}
    >
      {(title !== undefined || actions !== undefined) && (
        <div className="ui-settings-group__head">
          {foldable ? (
            <button
              type="button"
              className="ui-settings-group__toggle"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => setOpen((v) => !v)}
            >
              <span className="ui-settings-group__toggle-text">
                <span className="ui-settings-group__title" role="heading" aria-level={2}>{title}</span>
                {description !== undefined && <span className="ui-settings-group__desc">{description}</span>}
              </span>
              <ChevronDown size={16} aria-hidden="true" className="ui-settings-group__chevron" />
            </button>
          ) : (
            <div>
              {title !== undefined && <h2 className="ui-settings-group__title">{title}</h2>}
              {description !== undefined && <p className="ui-settings-group__desc">{description}</p>}
            </div>
          )}
          {actions !== undefined && expanded && <div className="ui-settings-group__actions">{actions}</div>}
        </div>
      )}
      <div id={bodyId} className="ui-settings-group__body" hidden={!expanded}>
        {children}
      </div>
    </section>
  );
};

/**
 * One setting: label + description on the left, control on the right.
 * `stacked` puts the control under the label (textareas, wide inputs).
 */
export const SettingsRow: React.FC<{
  label: React.ReactNode;
  description?: React.ReactNode;
  htmlFor?: string;
  stacked?: boolean;
  className?: string;
  id?: string;
  children?: React.ReactNode;
}> = ({ label, description, htmlFor, stacked = false, className, id, children }) => (
  <div id={id} className={cx("ui-settings-row", stacked && "ui-settings-row--stacked", className)}>
    <div className="ui-settings-row__text">
      {htmlFor !== undefined ? (
        <label className="ui-settings-row__label" htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <div className="ui-settings-row__label">{label}</div>
      )}
      {description !== undefined && <div className="ui-settings-row__desc">{description}</div>}
    </div>
    {children !== undefined && <div className="ui-settings-row__control">{children}</div>}
  </div>
);
