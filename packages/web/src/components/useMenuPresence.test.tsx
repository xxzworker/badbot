// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { MENU_MOTION_MS, useMenuPresence, type MenuPresence } from "./useMenuPresence.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let seen: MenuPresence[] = [];

const Harness: React.FC<{ open: boolean; exitMs: number }> = ({ open, exitMs }) => {
  seen.push(useMenuPresence(open, exitMs));
  return null;
};

describe("menu presence", () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (open: boolean, exitMs = MENU_MOTION_MS) =>
    act(() => root.render(<Harness open={open} exitMs={exitMs} />));
  const latest = () => seen.at(-1);

  beforeEach(() => {
    seen = [];
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("mounts on the render that opens it", () => {
    render(false);
    render(true);
    expect(latest()).toEqual({ mounted: true, closing: false });
  });

  it("stays mounted and closing for one motion, then unmounts", () => {
    render(true);
    render(false);
    expect(latest()).toEqual({ mounted: true, closing: true });
    act(() => vi.advanceTimersByTime(MENU_MOTION_MS - 1));
    expect(latest()?.mounted).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(latest()).toEqual({ mounted: false, closing: false });
  });

  it("stays open when reopened while folding away", () => {
    render(true);
    render(false);
    render(true);
    act(() => vi.advanceTimersByTime(MENU_MOTION_MS * 2));
    expect(latest()).toEqual({ mounted: true, closing: false });
  });

  it("unmounts on the closing render when there is no exit motion", () => {
    render(true, 0);
    render(false, 0);
    expect(latest()).toEqual({ mounted: false, closing: false });
  });
});
