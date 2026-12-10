import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { Button } from "./Button.js";
import { Modal } from "./Modal.js";

/* ---------------- toast ---------------- */

type ToastTone = "success" | "error" | "info";
export interface ToastOptions {
  onClick?: () => void;
  durationMs?: number;
}

interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
  onClick?: (() => void) | undefined;
}

export interface ToastApi {
  success: (message: string, options?: ToastOptions) => void;
  error: (message: string, options?: ToastOptions) => void;
  info: (message: string, options?: ToastOptions) => void;
}

/* ---------------- confirm ---------------- */

export interface ConfirmOptions {
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button for destructive actions. */
  danger?: boolean;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const noopToast: ToastApi = { success: () => {}, error: () => {}, info: () => {} };
const ToastContext = createContext<ToastApi>(noopToast);
const ConfirmContext = createContext<ConfirmFn>(() => Promise.resolve(false));

const TOAST_MS = 3200;
const ICONS = { success: CheckCircle2, error: AlertCircle, info: Info } as const;

/** Provides useToast() and useConfirm(). Mount once near the app root. */
export const FeedbackProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => setToasts((list) => list.filter((toast) => toast.id !== id)), []);
  const push = useCallback(
    (tone: ToastTone, message: string, options?: ToastOptions) => {
      const id = nextId.current++;
      const onClick = options?.onClick;
      setToasts((list) => [...list.slice(-3), { id, tone, message, onClick }]);
      const duration = options?.durationMs ?? (tone === "error" ? TOAST_MS * 2 : TOAST_MS);
      window.setTimeout(() => dismiss(id), duration);
    },
    [dismiss],
  );
  const toastApi = useMemo<ToastApi>(
    () => ({
      success: (message, options) => push("success", message, options),
      error: (message, options) => push("error", message, options),
      info: (message, options) => push("info", message, options),
    }),
    [push],
  );

  const [pending, setPending] = useState<(ConfirmOptions & { resolve: (ok: boolean) => void }) | null>(null);
  const confirm = useCallback<ConfirmFn>(
    (options) => new Promise<boolean>((resolve) => setPending({ ...options, resolve })),
    [],
  );
  const settle = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  return (
    <ToastContext.Provider value={toastApi}>
      <ConfirmContext.Provider value={confirm}>
        {children}
        <Modal
          open={pending !== null}
          onClose={() => settle(false)}
          title={pending?.title ?? ""}
          size="sm"
          footer={
            <>
              <Button variant="ghost" onClick={() => settle(false)}>
                {pending?.cancelLabel ?? "取消"}
              </Button>
              <Button variant={pending?.danger === true ? "danger" : "primary"} onClick={() => settle(true)} autoFocus>
                {pending?.confirmLabel ?? "确定"}
              </Button>
            </>
          }
        >
          {pending?.description !== undefined && <div className="ui-confirm__desc">{pending.description}</div>}
        </Modal>
        <div className="ui-toasts" role="region" aria-label="通知" aria-live="polite">
          {toasts.map((toast) => {
            const Icon = ICONS[toast.tone];
            return (
              <div
                key={toast.id}
                className={`ui-toast ui-toast--${toast.tone}${toast.onClick ? " is-clickable" : ""}`}
                role={toast.tone === "error" ? "alert" : "status"}
                onClick={() => {
                  if (toast.onClick) {
                    toast.onClick();
                    dismiss(toast.id);
                  }
                }}
                style={toast.onClick ? { cursor: "pointer" } : undefined}
              >
                <Icon size={16} aria-hidden="true" className="ui-toast__icon" />
                <span className="ui-toast__msg">{toast.message}</span>
                <button
                  type="button"
                  className="ui-toast__close"
                  aria-label="关闭通知"
                  onClick={(e) => {
                    e.stopPropagation();
                    dismiss(toast.id);
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      </ConfirmContext.Provider>
    </ToastContext.Provider>
  );
};

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

/** `if (await confirm({ title: "删除？", danger: true })) ...` — replaces window.confirm. */
export function useConfirm(): ConfirmFn {
  return useContext(ConfirmContext);
}
