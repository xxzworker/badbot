// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useDockedInset } from "./useDockedInset.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useDockedInset", () => {
  let host: HTMLDivElement;
  let root: Root;
  let observed: (() => void)[];

  beforeEach(() => {
    observed = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: () => void) {}
        observe() {
          observed.push(this.callback);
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

  it("reserves the composer's height as the list mounts, before the observer reports", () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(58);
    let bodyAtLayout: string | null = null;
    const Chat: React.FC = () => {
      const { bodyRef, dockedRef } = useDockedInset();
      // The list lands at its bottom in a layout effect; the inset must already be there.
      React.useLayoutEffect(() => {
        bodyAtLayout = bodyRef.current?.style.getPropertyValue("--docked-h") ?? null;
      }, [bodyRef]);
      return (
        <div ref={bodyRef}>
          <div ref={dockedRef} />
        </div>
      );
    };
    act(() => root.render(<Chat />));
    expect(bodyAtLayout).toBe("58px");
    expect(observed).toHaveLength(1);
  });
});
