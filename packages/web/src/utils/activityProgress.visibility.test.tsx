// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useActivityProgress } from "./activityProgress.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("pauses the visible clock while hidden and catches up when shown", () => {
  vi.useFakeTimers();
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const container = document.createElement("div");
  const root = createRoot(container);
  const Clock = (): React.ReactElement => {
    const { elapsed } = useActivityProgress("运行中", true);
    return <span>{elapsed}</span>;
  };
  act(() => root.render(<Clock />));
  act(() => vi.advanceTimersByTime(2000));
  expect(container.textContent).toBe("2");
  act(() => {
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(5000);
  });
  expect(container.textContent).toBe("2");
  act(() => {
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(container.textContent).toBe("7");
  act(() => root.unmount());
});
