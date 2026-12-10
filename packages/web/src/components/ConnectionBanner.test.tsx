// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionBanner } from "./ConnectionBanner.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ConnectionBanner", () => {
  it("says nothing while the first connection is still being made", () => {
    const html = renderToStaticMarkup(<ConnectionBanner status="connecting" />);
    expect(html).toBe("");
  });

  it("says nothing while it is still connected", () => {
    const html = renderToStaticMarkup(<ConnectionBanner status="connected" />);
    expect(html).toBe("");
  });

  it("does not flash a banner the moment the socket drops", () => {
    // A reconnect that lands within the grace period must stay invisible, so the first
    // render after a drop is empty and the banner only appears once the delay elapses.
    const html = renderToStaticMarkup(<ConnectionBanner status="reconnecting" onRetry={vi.fn()} />);
    expect(html).toBe("");
  });

  it("does not flash a closed connection either (e.g. remount teardown)", () => {
    const html = renderToStaticMarkup(<ConnectionBanner status="disconnected" />);
    expect(html).toBe("");
  });
});

describe("ConnectionBanner grace while the page is visible", () => {
  let container: HTMLDivElement;
  let root: Root;
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  function renderBanner(status: "reconnecting" | "disconnected" | "connected" | "connecting"): void {
    act(() => {
      root.render(<ConnectionBanner status={status} onRetry={vi.fn()} />);
    });
  }

  function setVisibility(state: DocumentVisibilityState): void {
    visibility = state;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }

  it("shows the reconnecting banner only after the grace period", () => {
    renderBanner("reconnecting");
    expect(container.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(container.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.textContent).toContain("连接已断开，正在尝试重新连接…");
  });

  it("hides a stale banner when the tab becomes visible again", () => {
    renderBanner("reconnecting");
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(container.textContent).toContain("连接已断开");

    setVisibility("hidden");
    expect(container.textContent).toBe("");

    setVisibility("visible");
    expect(container.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(container.textContent).toBe("");
  });

  it("does not greet a restored tab with a banner that was already due", () => {
    renderBanner("reconnecting");
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(container.textContent).toContain("连接已断开");

    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(container.textContent).toBe("");
  });

  it("does not count time spent in a hidden tab toward the grace period", () => {
    renderBanner("reconnecting");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    setVisibility("hidden");
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(container.textContent).toBe("");

    setVisibility("visible");
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(container.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.textContent).toContain("连接已断开");
  });
});
