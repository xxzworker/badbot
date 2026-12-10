import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { cx } from "./cx.js";
import { IconButton } from "./Button.js";

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  footer?: React.ReactNode;
  size?: "sm" | "md" | "lg";
  className?: string;
  children?: React.ReactNode;
}

/**
 * Native <dialog> modal: focus trap, Escape and inert background come from the browser.
 * Clicking the backdrop closes it.
 */
export const Modal: React.FC<ModalProps> = ({ open, onClose, title, description, footer, size = "md", className, children }) => {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // The browser centres a modal on the window; with the sidebar open that is left of the pane it
  // belongs to. Centre it on the <main> it was opened from instead, and keep that on resize.
  useEffect(() => {
    const dialog = ref.current;
    if (!open || dialog === null) return;
    const pane = dialog.parentElement?.closest("main");
    if (pane === null || pane === undefined) return;
    const place = (): void => {
      const rect = pane.getBoundingClientRect();
      const offset = rect.width < window.innerWidth - 1;
      dialog.style.left = offset ? `${String(rect.left)}px` : "";
      dialog.style.right = offset ? `${String(window.innerWidth - rect.right)}px` : "";
      dialog.style.maxWidth = offset ? `${String(rect.width - 32)}px` : "";
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={cx("ui-modal", `ui-modal--${size}`, className)}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      {open && (
        <div className="ui-modal__panel">
          <header className="ui-modal__head">
            <div>
              <h2 className="ui-modal__title">{title}</h2>
              {description !== undefined && <p className="ui-modal__desc">{description}</p>}
            </div>
            <IconButton icon={X} label="关闭" size="sm" onClick={onClose} />
          </header>
          {children !== undefined && <div className="ui-modal__body">{children}</div>}
          {footer !== undefined && <footer className="ui-modal__foot">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
};
