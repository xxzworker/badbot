// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessage } from "../types.js";
import { MessageBubble } from "./MessageBubble.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The message menu is a body portal anchored to the pointer, and it answers the keyboard the way the
 * sidebar row menu does: focus in on the first item, arrows walk it, Escape closes and returns the
 * focus to the dot that opened it.
 */
const message: ChatMessage = {
  id: "msg-1",
  botId: "bot-1",
  role: "assistant",
  text: "磁盘清理完了",
  createdAt: 1700000000000,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-ui-style");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll(".bubble-context-menu").forEach((menu) => menu.remove());
});

function mount(): void {
  act(() => {
    root.render(
      <MessageBubble
        message={message}
        tools={[]}
        isStreaming={false}
        isLastAssistant
        onOpenLightbox={() => undefined}
        onRetryMessage={() => undefined}
        onReact={() => undefined}
      />
    );
  });
}

function trigger(): HTMLElement {
  const el = container.querySelector<HTMLElement>(".bubble-menu-trigger");
  if (el === null) throw new Error("message has no menu trigger");
  return el;
}

function menu(): HTMLElement {
  const el = document.querySelector<HTMLElement>(".bubble-context-menu");
  if (el === null) throw new Error("menu did not open");
  return el;
}

function items(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".bubble-context-menu [role='menuitem']")];
}

function press(key: string): void {
  act(() => {
    menu().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

describe("message menu", () => {
  it("opens at the pointer, not at the bubble's right edge", () => {
    mount();
    const row = container.querySelector(".message-row");
    if (row === null) throw new Error("message row not rendered");
    act(() => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 420, clientY: 360 })
      );
    });
    expect(menu().style.left).toBe("420px");
    expect(menu().style.top).toBe("360px");
    expect(menu().getAttribute("role")).toBe("menu");
  });

  it("focuses the first item, walks the arrows and returns focus on Escape", () => {
    mount();
    const dot = trigger();
    act(() => dot.click());

    const list = items();
    expect(list.length).toBeGreaterThan(2);
    expect(document.activeElement).toBe(list[0]);
    // Roving tab stop: only the focused item is reachable with Tab.
    expect(list[0]?.tabIndex).toBe(0);
    expect(list[1]?.tabIndex).toBe(-1);

    press("ArrowDown");
    expect(document.activeElement).toBe(list[1]);
    expect(list[0]?.tabIndex).toBe(-1);
    expect(list[1]?.tabIndex).toBe(0);

    press("ArrowUp");
    expect(document.activeElement).toBe(list[0]);

    press("ArrowUp");
    expect(document.activeElement).toBe(list[list.length - 1]);

    press("Escape");
    expect(document.querySelector(".bubble-context-menu")).toBeNull();
    expect(document.activeElement).toBe(dot);
  });
});
