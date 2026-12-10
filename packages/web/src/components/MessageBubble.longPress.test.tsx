// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessage } from "../types.js";
import { MessageBubble } from "./MessageBubble.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Touch long press on a message bubble opens the same menu the dot and the right-click open.
 * jsdom has no PointerEvent, so the synthetic event carries the pointer fields by hand.
 */
function pointer(
  type: string,
  init: { x: number; y: number; pointerType?: string; pointerId?: number }
): MouseEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.x,
    clientY: init.y,
  });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "touch" });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "isPrimary", { value: true });
  return event;
}

const message: ChatMessage = {
  id: "msg-1",
  botId: "bot-1",
  role: "assistant",
  text: "磁盘清理完了",
  createdAt: 1700000000000,
};

let container: HTMLDivElement;
let root: Root;

function mount(text = message.text): void {
  const withText: ChatMessage = { ...message, text };
  act(() => {
    root.render(
      <MessageBubble
        message={withText}
        tools={[]}
        isStreaming={false}
        onOpenLightbox={() => undefined}
      />
    );
  });
}

function row(): HTMLElement {
  const el = container.querySelector(".message-row");
  if (!el) throw new Error("message row not rendered");
  return el as HTMLElement;
}

function pressTarget(): HTMLElement {
  const el = container.querySelector(".assistant-bubble .markdown-body");
  if (!el) throw new Error("bubble text not rendered");
  return el as HTMLElement;
}

function menuCount(): number {
  // The menu is a body portal, so it is not a descendant of the bubble's container.
  return document.querySelectorAll(".bubble-context-menu").length;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.documentElement.removeAttribute("data-ui-style");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("MessageBubble touch long press", () => {
  it("opens the menu after 450ms of holding still", () => {
    mount();
    const target = pressTarget();
    act(() => {
      target.dispatchEvent(pointer("pointerdown", { x: 40, y: 40 }));
      vi.advanceTimersByTime(449);
    });
    expect(menuCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(menuCount()).toBe(1);
    act(() => {
      target.dispatchEvent(pointer("pointerup", { x: 40, y: 40 }));
      vi.advanceTimersByTime(1000);
    });
    expect(menuCount()).toBe(1);
  });

  it("does not open when the finger moves more than 8px, as in a scroll", () => {
    mount();
    const target = pressTarget();
    act(() => {
      target.dispatchEvent(pointer("pointerdown", { x: 40, y: 40 }));
      vi.advanceTimersByTime(100);
      target.dispatchEvent(pointer("pointermove", { x: 55, y: 42 }));
      vi.advanceTimersByTime(1000);
    });
    expect(menuCount()).toBe(0);
  });

  it("keeps the menu shut when the finger lifts before the delay", () => {
    mount();
    const target = pressTarget();
    act(() => {
      target.dispatchEvent(pointer("pointerdown", { x: 40, y: 40 }));
      vi.advanceTimersByTime(200);
      target.dispatchEvent(pointer("pointerup", { x: 40, y: 40 }));
      vi.advanceTimersByTime(1000);
    });
    expect(menuCount()).toBe(0);
  });

  it("drops the click the finger produces after a long press", () => {
    mount();
    const target = pressTarget();
    act(() => {
      target.dispatchEvent(pointer("pointerdown", { x: 40, y: 40 }));
      vi.advanceTimersByTime(450);
    });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    let notCanceled = true;
    act(() => {
      notCanceled = row().dispatchEvent(click);
    });
    expect(notCanceled).toBe(false);
    expect(menuCount()).toBe(1);
  });

  it("leaves the mouse alone, so right-click keeps its own path", () => {
    mount();
    const target = pressTarget();
    act(() => {
      target.dispatchEvent(pointer("pointerdown", { x: 40, y: 40, pointerType: "mouse" }));
      vi.advanceTimersByTime(1000);
    });
    expect(menuCount()).toBe(0);

    act(() => {
      row().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(menuCount()).toBe(1);
  });

  it("does not hijack a press that starts on a button inside the bubble", () => {
    mount();
    const trigger = container.querySelector(".bubble-menu-trigger");
    if (!trigger) throw new Error("menu trigger not rendered");
    act(() => {
      trigger.dispatchEvent(pointer("pointerdown", { x: 40, y: 40 }));
      vi.advanceTimersByTime(1000);
    });
    expect(menuCount()).toBe(0);
  });
});
