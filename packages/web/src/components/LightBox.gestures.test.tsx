// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { Attachment } from "@pibot/protocol";
import { LightBox } from "./LightBox.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let onClose: () => void;
const urls = ["https://example.com/a.png", "https://example.com/b.png"];

beforeEach(async () => {
  // jsdom lays nothing out; give the picture a resting box so zoom limits are real
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 300 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 200 });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  onClose = vi.fn();
  await act(async () => root.render(<LightBox url={urls[0]!} urls={urls} onClose={onClose} />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
});

const overlay = () => container.querySelector(".lightbox-overlay") as HTMLElement;
const img = () => container.querySelector(".lightbox-content img") as HTMLImageElement;

type Point = [number, number];
function touch(type: string, touches: Point[], changed: Point[] = touches, target: EventTarget = img()): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const list = (points: Point[]) => points.map(([clientX, clientY]) => ({ clientX, clientY }));
  Object.defineProperty(event, "touches", { value: list(touches) });
  Object.defineProperty(event, "changedTouches", { value: list(changed) });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const translateX = () => Number(/translate\((-?[\d.]+)px/.exec(img().style.transform)?.[1] ?? 0);

function pinch(from: number, to: number) {
  touch("touchstart", [[100, 100], [100 + from, 100]]);
  const move = touch("touchmove", [[100, 100], [100 + to, 100]]);
  touch("touchend", [], [[100, 100], [100 + to, 100]]);
  return move;
}

describe("LightBox gestures", () => {
  it("zooms the picture with two fingers and keeps the browser from zooming the page", () => {
    const move = pinch(100, 200);
    expect(move.defaultPrevented).toBe(true);
    expect(img().style.transform).toContain("scale(2)");
    expect(img().classList.contains("is-zoomed")).toBe(true);
  });

  it("never zooms out past the resting size or beyond the limit", () => {
    pinch(100, 20);
    expect(img().style.transform).toBe("");
    pinch(100, 2000);
    expect(img().style.transform).toContain("scale(5)");
  });

  it("drags a zoomed picture only as far as its own edges", () => {
    pinch(100, 200);
    touch("touchstart", [[150, 150]]);
    touch("touchmove", [[1150, 150]]);
    touch("touchend", [], [[1150, 150]]);
    // scale 2 on a 300px picture leaves 150px of slack each way
    expect(img().style.transform).toMatch(/^translate\(150px, /);
  });

  it("gives a little past the zoom limits and springs back when let go", () => {
    touch("touchstart", [[100, 100], [200, 100]]);
    touch("touchmove", [[100, 100], [1100, 100]]);
    // ten times the size asked for, five allowed: the picture stretches a little past five
    const stretched = Number(/scale\(([\d.]+)\)/.exec(img().style.transform)?.[1]);
    expect(stretched).toBeGreaterThan(5);
    expect(stretched).toBeLessThan(10);
    expect(overlay().classList.contains("is-settling")).toBe(false);
    touch("touchend", [], [[100, 100], [1100, 100]]);
    expect(img().style.transform).toContain("scale(5)");
    expect(overlay().classList.contains("is-settling")).toBe(true);
  });

  it("lets a zoomed picture be pulled past its edge, and springs it back to the edge", () => {
    pinch(100, 200);
    touch("touchstart", [[150, 150]]);
    touch("touchmove", [[1150, 150]]);
    const pulled = translateX();
    expect(pulled).toBeGreaterThan(150);
    expect(pulled).toBeLessThan(1000);
    touch("touchend", [], [[1150, 150]]);
    expect(translateX()).toBe(150);
  });

  it("lets a flung picture glide on, but not one the finger stopped before lifting", () => {
    vi.useFakeTimers();
    try {
      pinch(100, 200);
      const drag = (wait: number) => {
        const x = translateX();
        touch("touchstart", [[150, 150]]);
        vi.advanceTimersByTime(20);
        touch("touchmove", [[160, 150]]);
        vi.advanceTimersByTime(wait);
        touch("touchend", [], [[160, 150]]);
        return translateX() - x;
      };
      expect(drag(200)).toBe(10);
      // half a pixel a millisecond carries it about a hundred pixels further
      expect(drag(0)).toBeCloseTo(10 + 0.5 * 199);
    } finally {
      vi.useRealTimers();
    }
  });

  it("slides the pictures with the finger, and flips once a swipe is far or fast enough", () => {
    vi.useFakeTimers();
    const src = () => img().getAttribute("src");
    const swipe = (from: number, to: number, ms: number, pause: number) => {
      touch("touchstart", [[from, 100]]);
      act(() => vi.advanceTimersByTime(ms));
      touch("touchmove", [[to, 100]]);
      act(() => vi.advanceTimersByTime(pause));
      touch("touchend", [], [[to, 100]]);
    };
    try {
      touch("touchstart", [[600, 100]]);
      touch("touchmove", [[500, 100]]);
      expect(translateX()).toBe(-100);
      // the next picture waits just off the right edge and comes along
      expect(container.querySelectorAll(".lightbox-neighbour")).toHaveLength(2);
      act(() => vi.advanceTimersByTime(200));
      touch("touchend", [], [[500, 100]]);
      // a tenth of a 1024px screen, slowly: it springs back
      expect(img().style.transform).toBe("");
      expect(overlay().classList.contains("is-settling")).toBe(true);
      expect(src()).toBe(urls[0]);

      // a third of the screen, slowly: the row slides a whole screen over, then the next picture is the current one
      swipe(600, 260, 100, 200);
      expect(translateX()).toBe(-(1024 + 16));
      expect(src()).toBe(urls[0]);
      act(() => vi.advanceTimersByTime(300));
      expect(src()).toBe(urls[1]);
      expect(img().style.transform).toBe("");
      expect(overlay().classList.contains("is-settling")).toBe(false);

      // a quick 60px flick flips too, and a finger down mid-slide finishes it at once
      swipe(500, 560, 20, 0);
      expect(src()).toBe(urls[1]);
      touch("touchstart", [[500, 100]]);
      expect(src()).toBe(urls[0]);
      touch("touchend", [], [[500, 100]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flip while zoomed, nor away from the only picture", () => {
    pinch(100, 200);
    touch("touchstart", [[600, 100]]);
    touch("touchmove", [[100, 100]]);
    touch("touchend", [], [[100, 100]]);
    expect(img().getAttribute("src")).toBe(urls[0]);

    // a picture of its own opens at rest
    act(() => root.render(<LightBox url={urls[1]!} onClose={onClose} />));
    expect(container.querySelector(".lightbox-neighbour")).toBeNull();
    touch("touchstart", [[600, 100]]);
    touch("touchmove", [[100, 100]]);
    // nothing to flip to: the picture gives a little and comes back
    expect(translateX()).toBe(-500 * 0.35);
    touch("touchend", [], [[100, 100]]);
    expect(img().style.transform).toBe("");
  });

  it("pulls the picture away with the finger, letting the page show through, and springs back when not far", () => {
    touch("touchstart", [[150, 100]]);
    touch("touchmove", [[150, 228]]);
    expect(img().style.transform).toBe("translate(0px, 128px) scale(1)");
    // half of a third of the 768px screen
    expect(overlay().style.getPropertyValue("--lightbox-backdrop")).toBe("0.5");
    touch("touchend", [], [[150, 160]]);
    expect(onClose).not.toHaveBeenCalled();
    expect(img().style.transform).toBe("");
    expect(overlay().style.getPropertyValue("--lightbox-backdrop")).toBe("");
  });

  it("closes on a swipe up or down at rest, but not while zoomed", () => {
    pinch(100, 200);
    touch("touchstart", [[150, 100]]);
    touch("touchmove", [[150, 300]]);
    touch("touchend", [], [[150, 300]]);
    expect(onClose).not.toHaveBeenCalled();
    pinch(100, 20);
    touch("touchstart", [[150, 100]]);
    touch("touchend", [], [[170, 300]]);
    expect(onClose).toHaveBeenCalledTimes(1);
    touch("touchstart", [[150, 300]]);
    touch("touchend", [], [[150, 150]]);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("is never a swipe once two fingers were down", () => {
    touch("touchstart", [[200, 100], [260, 100]]);
    touch("touchend", [[200, 100]], [[260, 100]]);
    touch("touchend", [], [[100, 100]]);
    expect(img().getAttribute("src")).toBe(urls[0]);
  });

  it("zooms in on a double tap and back out on the next", () => {
    const tap = () => {
      touch("touchstart", [[120, 80]]);
      return touch("touchend", [], [[120, 80]]);
    };
    tap();
    const second = tap();
    expect(second.defaultPrevented).toBe(true);
    expect(img().style.transform).toContain("scale(2.5)");
    tap();
    tap();
    expect(img().style.transform).toBe("");
  });

  it("opens the next picture at rest", () => {
    pinch(100, 300);
    act(() => (container.querySelector(".lightbox-nav-next") as HTMLButtonElement).click());
    expect(img().getAttribute("src")).toBe(urls[1]);
    expect(img().style.transform).toBe("");
  });

  function wheel(at: number, init: WheelEventInit) {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, "timeStamp", { value: at });
    act(() => {
      overlay().dispatchEvent(event);
    });
    return event;
  }
  const scale = () => Number(/scale\(([\d.]+)\)/.exec(img().style.transform)?.[1] ?? 1);

  it("keeps the wheel from scrolling the chat, and zooms on a trackpad pinch", () => {
    expect(wheel(0, { deltaY: 40 }).defaultPrevented).toBe(true);
    expect(img().style.transform).toBe("");
    wheel(1000, { deltaY: -100, ctrlKey: true });
    expect(scale()).toBeCloseTo(Math.E);
  });

  it("zooms a notch of the mouse wheel at a time, about the pointer", () => {
    // 100px right of the centre: that spot stays under the pointer (100 - 100 * 1.25 = -25)
    wheel(1000, { deltaY: -100, clientX: 100 });
    expect(img().style.transform).toBe("translate(-25px) scale(1.25)");
    expect(overlay().classList.contains("is-settling")).toBe(true);
    // a Mac reports its notch as 4px, Firefox in lines: each still one notch
    wheel(2000, { deltaY: -4.000244140625, clientX: 100 });
    wheel(3000, { deltaY: -3, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX: 100 });
    expect(scale()).toBeCloseTo(1.25 ** 3);
    wheel(4000, { deltaY: 100 });
    wheel(5000, { deltaY: 100 });
    wheel(6000, { deltaY: 100 });
    expect(img().style.transform).toBe("");
  });

  it("zooms a trackpad's scroll by the distance it streams", () => {
    wheel(1000, { deltaY: -10 });
    // the frames after the first come 16ms apart: 25px is half a notch
    wheel(1016, { deltaY: -25 });
    expect(scale()).toBeCloseTo(1.25 ** 1.5);
    expect(overlay().classList.contains("is-settling")).toBe(false);
  });

  it("shows the name the bot gave a picture next to the count, but not a stored id", () => {
    const made = { toolCallId: "call", prompt: "林夏" };
    const attachments: Attachment[] = [
      { kind: "image", url: urls[0]!, name: "林夏-正面.png", generated: made },
      { kind: "image", url: urls[1]!, name: "b.png", generated: made },
    ];
    act(() => root.render(<LightBox url={urls[0]!} urls={urls} attachments={attachments} onClose={onClose} />));
    const counter = () => container.querySelector(".lightbox-counter")?.textContent;
    expect(counter()).toBe("林夏-正面.png · 1 / 2");
    expect(container.querySelector(".lightbox-action")?.getAttribute("download")).toBe("林夏-正面.png");
    act(() => (container.querySelector(".lightbox-nav-next") as HTMLButtonElement).click());
    expect(counter()).toBe("2 / 2");
  });

  it("shows the small copy of a stored picture until the original has loaded", () => {
    const loads: HTMLImageElement[] = [];
    const RealImage = window.Image;
    vi.stubGlobal("Image", function Image() {
      const image = new RealImage();
      loads.push(image);
      return image;
    });
    try {
      const stored = "/api/v1/media/a.png";
      act(() => root.render(<LightBox url={stored} onClose={onClose} />));
      expect(img().getAttribute("src")).toBe(`${stored}?thumb`);
      expect(loads.at(-1)?.getAttribute("src")).toBe(stored);
      act(() => loads.at(-1)?.onload?.(new Event("load")));
      expect(img().getAttribute("src")).toBe(stored);
      expect(container.querySelector(".lightbox-action")?.getAttribute("href")).toBe(stored);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("packs every picture it flips through into one ZIP named after the set", async () => {
    const made = { toolCallId: "call", prompt: "林夏" };
    const attachments: Attachment[] = [
      { kind: "image", url: urls[0]!, name: "林夏-春装-1.png", generated: made },
      { kind: "image", url: urls[1]!, name: "林夏-春装-2.png", generated: made },
    ];
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      fetched.push(input);
      return new Response(input);
    });
    const packed: Blob[] = [];
    // jsdom has no object URLs
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: (blob: Blob) => (packed.push(blob), "blob:zip") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => undefined });
    const clicks: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download);
    });
    try {
      act(() => root.render(<LightBox url={urls[0]!} urls={urls} attachments={attachments} onClose={onClose} />));
      const button = [...container.querySelectorAll("button.lightbox-action")].find((node) => node.textContent === "全部下载（2 张）");
      await act(async () => (button as HTMLButtonElement).click());
      expect(fetched).toEqual(urls);
      expect(clicks).toEqual(["林夏-春装.zip"]);
      expect(packed[0]?.type).toBe("application/zip");
      expect(new TextDecoder().decode(await packed[0]!.arrayBuffer())).toContain("林夏-春装-2.png");
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("stops Safari's own pinch from zooming the page", () => {
    const gesture = new Event("gesturestart", { bubbles: true, cancelable: true });
    act(() => {
      img().dispatchEvent(gesture);
    });
    expect(gesture.defaultPrevented).toBe(true);
  });
});

describe("LightBox accessibility", () => {
  it("keeps Escape from the page behind, makes it inert, and gives focus back on close", () => {
    // Unmount the gesture suite's LightBox so its capture listener does not intercept this test's Escape.
    act(() => root.unmount());

    const host = document.createElement("div");
    document.body.appendChild(host);
    const localRoot = createRoot(host);
    const parentEscape = vi.fn();
    const onParentKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") parentEscape(e);
    };
    window.addEventListener("keydown", onParentKey);

    const Scene: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => (
      <>
        <div className="behind-lightbox">
          <button type="button" className="opener-btn">打开图片</button>
        </div>
        <LightBox url={open ? urls[0]! : null} urls={urls} onClose={onClose} />
      </>
    );

    try {
      const onClose = vi.fn();
      act(() => {
        localRoot.render(<Scene open={false} onClose={onClose} />);
      });
      const opener = host.querySelector(".opener-btn") as HTMLButtonElement;
      const behind = host.querySelector(".behind-lightbox") as HTMLElement;
      opener.focus();

      act(() => {
        localRoot.render(<Scene open={true} onClose={onClose} />);
      });
      expect(behind.hasAttribute("inert")).toBe(true);
      expect(host.querySelector(".lightbox-overlay")?.contains(document.activeElement)).toBe(true);

      const closeBtn = host.querySelector(".lightbox-close button") as HTMLElement;
      act(() => {
        closeBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(parentEscape).not.toHaveBeenCalled();

      act(() => {
        localRoot.render(<Scene open={false} onClose={onClose} />);
      });
      expect(behind.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(opener);
    } finally {
      window.removeEventListener("keydown", onParentKey);
      act(() => localRoot.unmount());
      host.remove();
    }
  });
});

describe("LightBox 复制链接", () => {
  it("copies the picture's address and says so until the next picture", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    try {
      const copy = () =>
        [...container.querySelectorAll<HTMLButtonElement>(".lightbox-action")].find((el) =>
          ["复制链接", "已复制"].includes(el.textContent ?? "")
        );
      await act(async () => {
        copy()?.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(urls[0]);
      expect(copy()?.textContent).toBe("已复制");

      act(() => container.querySelector<HTMLElement>(".lightbox-nav-next")?.click());
      expect(copy()?.textContent).toBe("复制链接");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
