// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { DETAILS_DRAWER_MOTION_MS, useDetailsPresence } from "./useDetailsPresence.js";
import type { DetailsView } from "./ChatDetailsPane.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let seen: { view: DetailsView | null; closing: boolean }[] = [];

const Harness: React.FC<{ open: DetailsView | null }> = ({ open }) => {
  const presence = useDetailsPresence(open);
  seen.push(presence);
  return <div data-open={presence.view ?? ""} data-closing={String(presence.closing)} />;
};

describe("details drawer presence", () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (open: DetailsView | null) => act(() => root.render(<Harness open={open} />));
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

  it("opens on the requested page", () => {
    render("memory");
    expect(latest()).toEqual({ view: "memory", closing: false });
  });

  it("switches pages without a closing motion", () => {
    render("main");
    render("schedule");
    expect(latest()).toEqual({ view: "schedule", closing: false });
  });

  it("stays mounted and closing for one motion, then unmounts", () => {
    render("main");
    render(null);
    // The exit needs the pane in the DOM: the view survives one render and the class can land.
    expect(latest()?.closing).toBe(true);
    expect(latest()?.view).toBe("main");
    act(() => vi.advanceTimersByTime(DETAILS_DRAWER_MOTION_MS - 1));
    expect(latest()?.view).toBe("main");
    act(() => vi.advanceTimersByTime(1));
    expect(latest()).toEqual({ view: null, closing: false });
  });

  it("keeps the drawer open when it is reopened while sliding out", () => {
    render("main");
    render(null);
    render("main");
    act(() => vi.advanceTimersByTime(DETAILS_DRAWER_MOTION_MS * 2));
    expect(latest()).toEqual({ view: "main", closing: false });
  });
});
