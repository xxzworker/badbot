// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { ChatMessage } from "../types.js";
import { MessageBubble } from "./MessageBubble.js";

const copied = vi.hoisted(() => [] as string[]);
vi.mock("../utils/clipboard.js", () => ({
  copyText: (text: string) => {
    copied.push(text);
    return Promise.resolve(true);
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A reply split into bubbles copies the bubble its menu was opened on, not the whole reply, and on a
 * touch screen (where bubbles are not selectable) 选择文本 hands that one bubble to the system.
 */
const reply: ChatMessage = {
  id: "msg-1",
  botId: "bot-1",
  role: "assistant",
  text: "第一段说明\n\n第二段说明",
  createdAt: 1700000000000,
};

let container: HTMLDivElement;
let root: Root;

function setTouchScreen(touch: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: touch && query === "(hover: none)",
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

beforeEach(() => {
  copied.length = 0;
  localStorage.clear();
  document.documentElement.removeAttribute("data-ui-style");
  setTouchScreen(false);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll(".bubble-context-menu").forEach((menu) => menu.remove());
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(message: ChatMessage = reply): void {
  act(() => {
    root.render(
      <MessageBubble message={message} tools={[]} isStreaming={false} onOpenLightbox={() => undefined} />
    );
  });
}

function bubbles(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(".assistant-bubble")];
}

function openMenuOn(bubble: HTMLElement | undefined): void {
  const dot = bubble?.querySelector<HTMLElement>(".bubble-menu-trigger");
  if (!dot) throw new Error("bubble has no menu trigger");
  act(() => dot.click());
}

function item(label: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>(".bubble-context-menu [role='menuitem']")].find(
    (el) => el.textContent === label
  );
}

async function choose(label: string): Promise<void> {
  const el = item(label);
  if (!el) throw new Error(`menu has no ${label}`);
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
}

describe("message menu copy", () => {
  it("copies only the bubble it was opened on", async () => {
    mount();
    expect(bubbles()).toHaveLength(2);
    openMenuOn(bubbles()[1]);
    await choose("复制文本");
    expect(copied).toEqual(["第二段说明"]);
  });

  it("offers the whole reply as 复制全部 when it is split", async () => {
    mount();
    openMenuOn(bubbles()[0]);
    await choose("复制全部");
    expect(copied).toEqual([reply.text]);
  });

  it("has no 复制全部 for a reply that is one bubble", () => {
    mount({ ...reply, text: "只有一段" });
    openMenuOn(bubbles()[0]);
    expect(item("复制文本")).toBeDefined();
    expect(item("复制全部")).toBeUndefined();
  });

  it("copies the bubble a right-click landed in", async () => {
    mount();
    const second = bubbles()[1]?.querySelector(".markdown-body");
    if (!second) throw new Error("second bubble not rendered");
    act(() => {
      second.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await choose("复制文本");
    expect(copied).toEqual(["第二段说明"]);
  });

  it("offers 选择文本 only on a touch screen", () => {
    mount();
    openMenuOn(bubbles()[0]);
    expect(item("选择文本")).toBeUndefined();
  });

  it("selects the bubble's text without its time, and lets go once the selection is gone", async () => {
    setTouchScreen(true);
    mount();
    openMenuOn(bubbles()[1]);
    await choose("选择文本");

    const second = bubbles()[1];
    expect(second?.classList.contains("is-selecting")).toBe(true);
    expect(bubbles()[0]?.classList.contains("is-selecting")).toBe(false);
    expect(window.getSelection()?.toString()).toBe("第二段说明");
    expect(document.querySelector(".bubble-context-menu")).toBeNull();

    act(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(second?.classList.contains("is-selecting")).toBe(false);
  });

  it("leaves a long press inside the selected bubble to the system", async () => {
    setTouchScreen(true);
    mount();
    openMenuOn(bubbles()[0]);
    await choose("选择文本");

    vi.useFakeTimers();
    const text = bubbles()[0]?.querySelector(".markdown-body");
    if (!text) throw new Error("bubble text not rendered");
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    Object.defineProperty(down, "pointerType", { value: "touch" });
    Object.defineProperty(down, "pointerId", { value: 1 });
    Object.defineProperty(down, "isPrimary", { value: true });
    act(() => {
      text.dispatchEvent(down);
      vi.advanceTimersByTime(1000);
    });
    expect(document.querySelector(".bubble-context-menu")).toBeNull();
    expect(window.getSelection()?.toString()).toBe("第一段说明");
  });
});

describe("message menu 复制链接", () => {
  const linked: ChatMessage = { ...reply, text: "报告在 [这里](https://example.com/report?id=7)，看完告诉我" };

  it("copies the link a right-click landed on", async () => {
    mount(linked);
    const link = container.querySelector(".markdown-body a");
    if (!link) throw new Error("link not rendered");
    act(() => {
      link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await choose("复制链接");
    expect(copied).toEqual(["https://example.com/report?id=7"]);
    expect(document.querySelector(".bubble-context-menu")).toBeNull();
  });

  it("takes a bubble's only link from a press anywhere on it", () => {
    mount(linked);
    openMenuOn(bubbles()[0]);
    expect(item("复制链接")).toBeDefined();
  });

  it("has no 复制链接 on a bubble without a link", () => {
    mount();
    openMenuOn(bubbles()[0]);
    expect(item("复制链接")).toBeUndefined();
  });

  it("copies a file's address, made absolute, from a message that is only the file", async () => {
    mount({ ...reply, role: "user", text: "", attachments: [{ kind: "file", url: "/media/report.pdf", name: "report.pdf" }] });
    const card = container.querySelector(".file-card");
    if (!card) throw new Error("file card not rendered");
    act(() => {
      card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(item("复制文本")).toBeUndefined();
    await choose("复制链接");
    expect(copied).toEqual([`${window.location.origin}/media/report.pdf`]);
  });

  it("opens from a long press on the link and keeps the lifting finger from following it", () => {
    setTouchScreen(true);
    mount(linked);
    vi.useFakeTimers();
    const link = container.querySelector<HTMLElement>(".markdown-body a");
    if (!link) throw new Error("link not rendered");
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    Object.defineProperty(down, "pointerType", { value: "touch" });
    Object.defineProperty(down, "pointerId", { value: 1 });
    Object.defineProperty(down, "isPrimary", { value: true });
    act(() => {
      link.dispatchEvent(down);
      vi.advanceTimersByTime(500);
    });
    expect(item("复制链接")).toBeDefined();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
  });
});
