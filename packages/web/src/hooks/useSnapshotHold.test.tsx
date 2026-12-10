// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SNAPSHOT_HOLD_MS, useSnapshotHold } from "./useSnapshotHold.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useSnapshotHold", () => {
  let host: HTMLDivElement;
  let root: Root;
  let held: boolean[];

  const Probe: React.FC<{ id: string | null; cached: boolean }> = ({ id, cached }) => {
    held.push(useSnapshotHold(id, cached));
    return null;
  };
  const render = (id: string | null, cached: boolean) => act(() => root.render(<Probe id={id} cached={cached} />));

  beforeEach(() => {
    vi.useFakeTimers();
    held = [];
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("waits for the server's page and lets go the moment it lands", () => {
    render("bot:a", true);
    expect(held.at(-1)).toBe(true);
    render("bot:a", false);
    expect(held.at(-1)).toBe(false);
  });

  it("shows the snapshot when the server is slower than the hold", () => {
    render("bot:a", true);
    act(() => vi.advanceTimersByTime(SNAPSHOT_HOLD_MS));
    expect(held.at(-1)).toBe(false);
    // Coming back to it later does not wait again.
    render("bot:b", false);
    render("bot:a", true);
    expect(held.at(-1)).toBe(false);
  });

  it("holds each conversation on its own clock", () => {
    render("bot:a", true);
    act(() => vi.advanceTimersByTime(SNAPSHOT_HOLD_MS));
    render("bot:b", true);
    expect(held.at(-1)).toBe(true);
  });

  it("never holds a conversation the server already answered for", () => {
    render("bot:a", false);
    render(null, true);
    expect(held.every((value) => !value)).toBe(true);
  });
});
