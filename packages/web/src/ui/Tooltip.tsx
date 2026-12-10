import React, { useState, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { cx } from "./cx.js";

export interface TooltipProps {
  content: React.ReactNode;
  children: React.ReactElement;
  side?: "right" | "top" | "bottom" | "left";
  disabled?: boolean;
  delay?: number;
  className?: string;
}

interface Coords {
  top: number;
  left: number;
}

/**
 * Lightweight floating tooltip that renders into document.body via Portal.
 * Never clipped by ancestor overflow: hidden boundaries.
 */
export const Tooltip: React.FC<TooltipProps> = ({
  content,
  children,
  side = "right",
  disabled = false,
  delay = 120,
  className,
}) => {
  const [visible, setVisible] = useState(false);
  const [coords, setCoords] = useState<Coords | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const offset = 8;

    let top = 0;
    let left = 0;

    switch (side) {
      case "right":
        top = rect.top + rect.height / 2;
        left = rect.right + offset;
        break;
      case "left":
        top = rect.top + rect.height / 2;
        left = rect.left - offset;
        break;
      case "top":
        top = rect.top - offset;
        left = rect.left + rect.width / 2;
        break;
      case "bottom":
        top = rect.bottom + offset;
        left = rect.left + rect.width / 2;
        break;
    }

    setCoords({ top, left });
  }, [side]);

  const handleMouseEnter = (e: React.MouseEvent) => {
    // Call existing child mouse enter if present
    const childProps = children.props as { onMouseEnter?: (e: React.MouseEvent) => void };
    childProps.onMouseEnter?.(e);

    if (disabled || !content) return;

    clearTimer();
    timerRef.current = setTimeout(() => {
      updatePosition();
      setVisible(true);
    }, delay);
  };

  const handleMouseLeave = (e: React.MouseEvent) => {
    const childProps = children.props as { onMouseLeave?: (e: React.MouseEvent) => void };
    childProps.onMouseLeave?.(e);

    clearTimer();
    setVisible(false);
  };

  const handleClick = (e: React.MouseEvent) => {
    const childProps = children.props as { onClick?: (e: React.MouseEvent) => void };
    childProps.onClick?.(e);

    clearTimer();
    setVisible(false);
  };

  useEffect(() => {
    return () => {
      clearTimer();
    };
  }, []);

  // Update position on scroll/resize if open
  useEffect(() => {
    if (!visible) return;
    const handleScroll = () => {
      setVisible(false);
    };
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [visible]);

  // Clone child with ref and event handlers
  const trigger = React.cloneElement(children, {
    ref: (node: HTMLElement | null) => {
      triggerRef.current = node;
      const childRef = (children as unknown as { ref?: React.Ref<HTMLElement> }).ref;
      if (typeof childRef === "function") {
        childRef(node);
      } else if (childRef && typeof childRef === "object") {
        (childRef as React.MutableRefObject<HTMLElement | null>).current = node;
      }
    },
    onMouseEnter: handleMouseEnter,
    onMouseLeave: handleMouseLeave,
    onClick: handleClick,
  });

  const portalElement =
    visible && coords && typeof document !== "undefined"
      ? createPortal(
          <div
            className={cx("ui-floating-tooltip", `ui-floating-tooltip--${side}`, className)}
            style={{
              top: `${coords.top}px`,
              left: `${coords.left}px`,
            }}
            role="tooltip"
            aria-hidden="true"
          >
            {content}
          </div>,
          document.body
        )
      : null;

  return (
    <>
      {trigger}
      {portalElement}
    </>
  );
};
