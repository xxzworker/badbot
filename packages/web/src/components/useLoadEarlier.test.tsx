// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EarlierHistoryEdge } from "./EarlierHistoryEdge.js";
import { useLoadEarlier } from "./useLoadEarlier.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const ROW = 100;
let root: Root;
let host: HTMLDivElement;
let scrollTop = 0;
let list: HTMLDivElement | null = null;

const onLoadEarlier = vi.fn();
function Chat({ rows, loading, chat = "a" }: { rows: number[]; loading: boolean; chat?: string }) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  useLoadEarlier({ resetKey: chat, containerRef, canLoad: !loading, loading, count: rows.length, onLoadEarlier });
  return (
    <div
      ref={(el) => {
        containerRef.current = el;
        list = el;
        if (el === null) return;
        Object.defineProperty(el, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
        Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => el.querySelectorAll(".message-row").length * ROW });
        Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
      }}
    >
      <div>{rows.map((row) => <div key={row} className="message-row">{row}</div>)}</div>
    </div>
  );
}

beforeEach(() => {
  scrollTop = 0;
  onLoadEarlier.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // Rows stack 100px apart under a list whose top edge is at 0.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === list) return new DOMRect(0, 0, 300, 400);
    const rows = list === null ? [] : [...list.querySelectorAll(".message-row")];
    return new DOMRect(0, rows.indexOf(this) * ROW - scrollTop, 300, ROW);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])(
  "keeps the reader's row in place in the frame a page lands, right after a scroll (loading shown first: %s)",
  (loadingShown) => {
    // Near the top on open: the list asks for the page at once.
    scrollTop = 50;
    act(() => root.render(<Chat rows={[10, 11, 12, 13, 14, 15]} loading={false} />));
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    // A fast answer comes back before React rendered the request: no "loading" commit at all.
    if (loadingShown) act(() => root.render(<Chat rows={[10, 11, 12, 13, 14, 15]} loading={true} />));
    // The reader keeps going up 30px while the page is on its way.
    scrollTop = 20;
    list?.dispatchEvent(new Event("scroll"));
    act(() => root.render(<Chat rows={[5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]} loading={false} />));
    // Five rows landed above: the list moves by them and keeps the reader's own 30px.
    expect(scrollTop).toBe(520);
  },
);

it("does not carry the last conversation's place into the next one", () => {
  vi.useFakeTimers();
  try {
    // The reader is at the top of chat A; its older page is on its way.
    scrollTop = 50;
    act(() => root.render(<Chat rows={[10, 11, 12, 13, 14, 15]} loading={false} />));
    act(() => root.render(<Chat rows={[10, 11, 12, 13, 14, 15]} loading={true} />));
    // They open chat B, which stands at its bottom.
    scrollTop = 600;
    act(() => root.render(<Chat chat="b" rows={[20, 21, 22, 23, 24, 25, 26, 27, 28, 29]} loading={false} />));
    list?.dispatchEvent(new Event("scroll"));
    act(() => vi.advanceTimersByTime(1000));
    expect(scrollTop).toBe(600);
  } finally {
    vi.useRealTimers();
  }
});

it("holds the edge's height while older pages remain and folds it after the last", () => {
  act(() => root.render(<EarlierHistoryEdge loading={false} more={true} />));
  expect(host.querySelector(".history-edge")?.classList.contains("is-end")).toBe(false);
  act(() => root.render(<EarlierHistoryEdge loading={false} more={false} />));
  expect(host.querySelector(".history-edge")?.classList.contains("is-end")).toBe(true);
});
