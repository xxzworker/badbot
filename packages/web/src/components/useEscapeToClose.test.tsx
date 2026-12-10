// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { useEscapeToClose } from "./useEscapeToClose.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Harness: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  useEscapeToClose(open, onClose);
  return null;
};

describe("useEscapeToClose", () => {
  let container: HTMLDivElement;
  let root: Root;

  // From a real target, so the whole capture path (window -> document -> body) runs as it does in
  // the app, where a layer above closes itself on document while the drawer listens on window.
  const press = (key = "Escape") => act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.querySelectorAll("[role='menu']").forEach((node) => node.remove());
  });

  it("closes the layer on Escape", () => {
    const onClose = vi.fn();
    act(() => root.render(<Harness open onClose={onClose} />));
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores keys other than Escape", () => {
    const onClose = vi.fn();
    act(() => root.render(<Harness open onClose={onClose} />));
    press("Enter");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does nothing while it is closed", () => {
    const onClose = vi.fn();
    act(() => root.render(<Harness open={false} onClose={onClose} />));
    press();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves Escape to a menu that is above it", () => {
    const onClose = vi.fn();
    act(() => root.render(<Harness open onClose={onClose} />));
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    press();
    expect(onClose).not.toHaveBeenCalled();
    menu.remove();
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("still defers when the layer above closes itself on the same key", () => {
    const onClose = vi.fn();
    act(() => root.render(<Harness open onClose={onClose} />));
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    // The ⋮ menu unmounts from its own Escape handler before the drawer's listener on window runs.
    const closeMenu = (event: KeyboardEvent) => {
      if (event.key === "Escape" && menu.isConnected) menu.remove();
    };
    document.addEventListener("keydown", closeMenu, true);
    press();
    document.removeEventListener("keydown", closeMenu, true);
    expect(menu.isConnected).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stops listening once it is closed", () => {
    const onClose = vi.fn();
    act(() => root.render(<Harness open onClose={onClose} />));
    act(() => root.render(<Harness open={false} onClose={onClose} />));
    press();
    expect(onClose).not.toHaveBeenCalled();
  });
});
