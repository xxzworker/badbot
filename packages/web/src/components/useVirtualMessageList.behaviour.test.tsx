// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVirtualMessageList } from "./useVirtualMessageList.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const keyOf = (item: number) => String(item);
let root: Root;
let host: HTMLDivElement;
const observe = vi.fn();
function List({ count }: { count: number }) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const { virtualItems, measureRef } = useVirtualMessageList({ items: Array.from({ length: count }, (_, i) => i), getItemKey: keyOf, containerRef, threshold: 3 });
  return <div ref={containerRef}>{virtualItems.map((item) => <div key={item} ref={measureRef(String(item))}>{item}</div>)}</div>;
}
beforeEach(() => {
  observe.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe = observe; unobserve() {} disconnect() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
it("measures rows when a growing chat first crosses the virtualization threshold", () => {
  act(() => root.render(<List count={2} />));
  expect(observe).not.toHaveBeenCalled();
  act(() => root.render(<List count={5} />));
  expect(observe).toHaveBeenCalled();
  expect(host.querySelector('[data-virtual-key="0"]')).not.toBeNull();
});

it("skips anchor-based scroll adjustment when items are prepended", () => {
  let scrollTopWrites = 0;
  function ListWithContainer({ items }: { items: number[] }) {
    const containerRef = React.useRef<HTMLDivElement>(null);
    const { virtualItems, measureRef } = useVirtualMessageList({
      items,
      getItemKey: keyOf,
      containerRef,
      threshold: 3,
    });
    return (
      <div
        ref={(el) => {
          (containerRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
          if (el) {
            Object.defineProperty(el, "scrollHeight", { value: items.length * 80, configurable: true });
            Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
            Object.defineProperty(el, "scrollTop", {
              configurable: true,
              get: () => 100,
              set: () => { scrollTopWrites++; },
            });
            el.getBoundingClientRect = () => new DOMRect(0, 0, 300, 400);
          }
        }}
      >
        {virtualItems.map((item) => (
          <div key={item} ref={measureRef(String(item))}>{item}</div>
        ))}
      </div>
    );
  }

  const initial = Array.from({ length: 5 }, (_, i) => i);
  act(() => root.render(<ListWithContainer items={initial} />));
  scrollTopWrites = 0;

  // Prepend items (simulating history load)
  const prepended = [-3, -2, -1, ...initial];
  act(() => root.render(<ListWithContainer items={prepended} />));

  // Within the settle window (600ms), anchor-based scrollTop adjustments should be skipped.
  // The list length changed, so useLoadEarlier handles scroll preservation, not this hook.
  expect(scrollTopWrites).toBe(0);
});

it("shows every row in the commit that crosses the threshold, so the rows on screen stay mounted", () => {
  const seen: number[] = [];
  function Growing({ items }: { items: number[] }) {
    const containerRef = React.useRef<HTMLDivElement>(null);
    const { virtualItems, measureRef } = useVirtualMessageList({ items, getItemKey: keyOf, containerRef, threshold: 3 });
    // Runs after the hook's own layout effects, in the same commit, before any re-render they ask for.
    React.useLayoutEffect(() => { seen.push(containerRef.current?.childElementCount ?? 0); });
    return <div ref={containerRef}>{virtualItems.map((item) => <div key={item} ref={measureRef(String(item))}>{item}</div>)}</div>;
  }
  act(() => root.render(<Growing items={[0, 1]} />));
  seen.length = 0;
  // A page of history lands above the two rows: the window kept from mount covered rows 0..2 only.
  act(() => root.render(<Growing items={[-3, -2, -1, 0, 1]} />));
  expect(seen[0]).toBe(5);
});
