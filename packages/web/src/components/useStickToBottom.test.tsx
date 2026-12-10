// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStickToBottom } from "./useStickToBottom.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let unreadCount = 0;
let chatScrolled: () => void = () => undefined;
function Chat({ count, rowIds = Array.from({ length: count }, (_, i) => String(i)), lastIsOwn = false }: {
  count: number; rowIds?: string[]; lastIsOwn?: boolean;
}) {
  const input = { resetKey: "b", rowIds, lastIsOwn };
  const stick = useStickToBottom(input);
  const { containerRef, contentRef } = stick;
  unreadCount = stick.unreadCount;
  chatScrolled = stick.handleScroll;
  return count === 0 ? null : <div ref={containerRef}><div ref={contentRef}><div id="msg-unread" ref={(node) => {
    const container = node?.parentElement?.parentElement;
    if (!node || !container) return;
    Object.defineProperties(container, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 400, configurable: true } });
    container.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    node.getBoundingClientRect = () => ({ top: 1200 - container.scrollTop }) as DOMRect;
  }} /></div></div>;
}
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { callback(0); return 1; }));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
/** A chat opens at its latest message; these start with the reader scrolled up to the top. */
const scrollUp = () => act(() => {
  (host.firstElementChild as HTMLElement).scrollTop = 0;
  chatScrolled();
});

it.each([false, true])("does not count prepended history or jump down when the tail is own: %s", (lastIsOwn) => {
  act(() => root.render(<Chat count={2} rowIds={["a", "b"]} lastIsOwn={lastIsOwn} />));
  scrollUp();
  const before = host.firstElementChild?.scrollTop;
  const frames = vi.mocked(requestAnimationFrame).mock.calls.length;
  act(() => root.render(<Chat count={4} rowIds={["old-1", "old-2", "a", "b"]} lastIsOwn={lastIsOwn} />));
  expect(unreadCount).toBe(0);
  expect(host.firstElementChild?.scrollTop).toBe(before);
  expect(vi.mocked(requestAnimationFrame).mock.calls).toHaveLength(frames);
});

it("counts only appended messages when older history and a live reply arrive together", () => {
  act(() => root.render(<Chat count={2} rowIds={["a", "b"]} />));
  scrollUp();
  act(() => root.render(<Chat count={5} rowIds={["old-1", "old-2", "a", "b", "new-1"]} />));
  expect(unreadCount).toBe(1);
  act(() => root.render(<Chat count={6} rowIds={["old-1", "old-2", "a", "b", "new-1", "new-2"]} />));
  expect(unreadCount).toBe(2);
});

const ROW = 100;
const VIEW = 300;

/** A list with no layout engine: rows stand ROW apart below `grow.above`, `grow.below` under them; the scroll position lives in `grow` too. */
function fakeLayout(container: HTMLElement, count: number, grow: { above: number; below?: number; scrollTop: number }) {
  Object.defineProperty(container, "scrollTop", {
    configurable: true,
    get: () => grow.scrollTop,
    set: (value: number) => {
      grow.scrollTop = Math.max(0, Math.min(value, count * ROW + grow.above + (grow.below ?? 0) - VIEW));
    },
  });
  Object.defineProperty(container, "scrollHeight", { configurable: true, get: () => count * ROW + grow.above + (grow.below ?? 0) });
  Object.defineProperty(container, "clientHeight", { configurable: true, get: () => VIEW });
  container.getBoundingClientRect = () => new DOMRect(0, 0, 300, VIEW);
  container.querySelectorAll<HTMLElement>('[id^="msg-"]').forEach((row, index) => {
    row.getBoundingClientRect = () => new DOMRect(0, grow.above + index * ROW - grow.scrollTop, 300, ROW);
  });
}

describe("useStickToBottom", () => {
  let host: HTMLDivElement;
  let root: Root;
  let resize: (() => void)[];

  beforeEach(() => {
    resize = [];
    // A frame comes after the current task, as in a browser.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: (entries: { target: Element }[]) => void) {}
        observe(target: Element) {
          resize.push(() => this.callback([{ target }]));
        }
        disconnect() {}
      },
    );
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  let scrolled: () => void = () => undefined;
  function List({
    count,
    grow,
    onState,
    chat = "bot:a",
    version = 0,
    rowIds,
    lastIsOwn = false,
  }: {
    count: number;
    grow: { above: number; below?: number; scrollTop: number };
    onState: (scrolledUp: boolean) => void;
    chat?: string;
    version?: number;
    rowIds?: string[];
    lastIsOwn?: boolean;
  }) {
    const computedRowIds = React.useMemo(
      () => rowIds ?? Array.from({ length: count }, (_, i) => `${chat}-r${i}`),
      [rowIds, count, chat, version],
    );
    const { containerRef, contentRef, isScrolledUp, handleScroll } = useStickToBottom({
      resetKey: chat,
      // `version` hands over a new array of the same rows, as every update of the messages does.
      rowIds: computedRowIds,
      lastIsOwn,
    });
    onState(isScrolledUp);
    scrolled = handleScroll;
    // Layout is faked before the hook's layout effect lands the list.
    const setContainer = (el: HTMLDivElement | null) => {
      (containerRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
      if (el) fakeLayout(el, count, grow);
    };
    if (count === 0) return <div />;
    return (
      <div ref={setContainer}>
        <div ref={contentRef}>
          {Array.from({ length: count }, (_, i) => (
            <div key={i} id={`msg-${i}`} />
          ))}
        </div>
      </div>
    );
  }

  const BOTTOM = 12 * ROW - VIEW;

  it("opens at the latest message when the history fills an empty list", () => {
    const grow = { above: 0, scrollTop: 0 };
    let scrolledUp = true;
    const onState = (value: boolean) => {
      scrolledUp = value;
    };
    act(() => root.render(<List count={0} grow={grow} onState={onState} />));
    act(() => root.render(<List count={12} grow={grow} onState={onState} />));
    expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM);
    expect(scrolledUp).toBe(false);
  });

  const nextFrame = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });

  it("opens a chat at its latest message again after the reader left it scrolled up", async () => {
    const grow = { above: 0, scrollTop: 0 };
    let scrolledUp = false;
    const onState = (value: boolean) => {
      scrolledUp = value;
    };
    act(() => root.render(<List count={12} grow={grow} onState={onState} />));
    await nextFrame();
    act(() => {
      grow.scrollTop = 200;
      scrolled();
    });
    // Whatever would remember the spot has had its frame.
    await nextFrame();
    expect(scrolledUp).toBe(true);
    act(() => root.render(<List count={12} grow={grow} onState={onState} chat="bot:b" />));
    act(() => root.render(<List count={12} grow={grow} onState={onState} chat="bot:a" />));
    expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM);
    expect(scrolledUp).toBe(false);
  });

  it("keeps the latest message in view while content above it grows", () => {
    const grow = { above: 0, scrollTop: 0 };
    act(() => root.render(<List count={12} grow={grow} onState={() => undefined} />));
    // A picture above finishes loading: everything below it moves down 140px.
    grow.above = 140;
    act(() => {
      for (const report of resize) report();
    });
    expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM + 140);
  });

  it("slides, not jumps, when an update of the same rows comes with growth", async () => {
    // A send is acknowledged: the delivery mark changes and the working line takes its 30px in the
    // same commit. The rows are the same ones, so the list must slide, not jump mid-way.
    const animate = vi.fn();
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("no-preference") }));
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, below: 0, scrollTop: 0 };
      act(() => root.render(<List count={12} grow={grow} onState={() => undefined} />));
      await nextFrame();
      // Past the landing's settle time, when changes slide.
      now.mockReturnValue(5_000);
      grow.below = 30;
      act(() => root.render(<List count={12} grow={grow} onState={() => undefined} version={1} />));
      act(() => {
        for (const report of resize) report();
      });
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM + 30);
      expect(animate).toHaveBeenCalledTimes(1);
      expect(animate.mock.calls[0]?.[0]).toEqual([{ transform: "translateY(30px)" }, { transform: "none" }]);
    } finally {
      now.mockRestore();
      delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  it("brings an own message into view within 320ms of a wheel event while stuck", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, scrollTop: 0 };
      act(() => root.render(<List count={12} grow={grow} onState={() => undefined} />));
      await nextFrame();
      act(() => {
        host.firstElementChild!.dispatchEvent(new WheelEvent("wheel", { deltaY: 16 }));
      });
      now.mockReturnValue(1_100);
      act(() => root.render(<List count={13} grow={grow} onState={() => undefined} lastIsOwn />));
      now.mockReturnValue(2_000);
      await nextFrame();
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(13 * ROW - VIEW);
    } finally {
      now.mockRestore();
    }
  });

  it("glides an own message into view while scrolled up", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, scrollTop: 0 };
      let scrolledUp = false;
      const onState = (value: boolean) => {
        scrolledUp = value;
      };
      act(() => root.render(<List count={12} grow={grow} onState={onState} />));
      await nextFrame();
      act(() => {
        grow.scrollTop = 200;
        scrolled();
      });
      await nextFrame();
      expect(scrolledUp).toBe(true);
      now.mockReturnValue(1_500);
      act(() => root.render(<List count={13} grow={grow} onState={onState} lastIsOwn />));
      now.mockReturnValue(2_500);
      await nextFrame();
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(13 * ROW - VIEW);
      expect(scrolledUp).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("glides to the bottom when an optimistic id is replaced by the server id while scrolled up", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, scrollTop: 0 };
      let scrolledUp = false;
      const onState = (value: boolean) => {
        scrolledUp = value;
      };
      const base = Array.from({ length: 12 }, (_, i) => `r${i}`);
      act(() => root.render(<List count={13} rowIds={[...base, "opt-1"]} grow={grow} onState={onState} lastIsOwn />));
      await nextFrame();
      act(() => {
        grow.scrollTop = 200;
        scrolled();
      });
      await nextFrame();
      expect(scrolledUp).toBe(true);
      now.mockReturnValue(1_500);
      act(() => root.render(<List count={13} rowIds={[...base, "srv-1"]} grow={grow} onState={onState} lastIsOwn />));
      now.mockReturnValue(2_500);
      await nextFrame();
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(13 * ROW - VIEW);
      expect(scrolledUp).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("finishes an own-message glide even if downward wheel momentum keeps firing or another own message lands mid-glide", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, scrollTop: 0 };
      act(() => root.render(<List count={12} grow={grow} onState={() => undefined} />));
      await nextFrame();
      act(() => {
        host.firstElementChild!.dispatchEvent(new WheelEvent("wheel", { deltaY: 12 }));
      });
      now.mockReturnValue(1_100);
      act(() => root.render(<List count={13} grow={grow} onState={() => undefined} lastIsOwn />));
      // Trackpad downward momentum keeps firing wheel events after send, and a second send lands mid-glide.
      act(() => {
        host.firstElementChild!.dispatchEvent(new WheelEvent("wheel", { deltaY: 4 }));
      });
      now.mockReturnValue(1_150);
      act(() => root.render(<List count={14} grow={grow} onState={() => undefined} lastIsOwn />));
      now.mockReturnValue(2_500);
      await nextFrame();
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(14 * ROW - VIEW);
    } finally {
      now.mockRestore();
    }
  });

  it("does not pin a non-own message within 320ms of a wheel gesture", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, scrollTop: 0 };
      act(() => root.render(<List count={12} grow={grow} onState={() => undefined} />));
      await nextFrame();
      act(() => {
        host.firstElementChild!.dispatchEvent(new WheelEvent("wheel", { deltaY: 12 }));
      });
      now.mockReturnValue(1_100);
      act(() => root.render(<List count={13} grow={grow} onState={() => undefined} lastIsOwn={false} />));
      now.mockReturnValue(2_000);
      await nextFrame();
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM);
    } finally {
      now.mockRestore();
    }
  });

  it("pins growth that waited out a gesture once the gesture is over", async () => {
    // The working line takes its 30px just after a send, inside a gesture's 320ms: it must not stay
    // under the composer until the reply's row lands.
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const grow = { above: 0, below: 0, scrollTop: 0 };
      act(() => root.render(<List count={12} grow={grow} onState={() => undefined} />));
      await nextFrame();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      act(() => {
        host.firstElementChild!.dispatchEvent(new WheelEvent("wheel", { deltaY: 0 }));
      });
      now.mockReturnValue(1_100);
      grow.below = 30;
      // The content's report, not the viewport's.
      act(() => resize.at(-1)?.());
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM);
      now.mockReturnValue(1_400);
      act(() => vi.advanceTimersByTime(300));
      expect((host.firstElementChild as HTMLElement).scrollTop).toBe(BOTTOM + 30);
    } finally {
      vi.useRealTimers();
      now.mockRestore();
    }
  });
});
