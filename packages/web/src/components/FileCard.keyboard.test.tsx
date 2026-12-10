// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FileCard } from "./FileCard.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("leaves a file download link's Enter key to the browser", () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const preview = vi.fn();
  try {
    act(() => root.render(<FileCard name="报告.pdf" href="/media/a.pdf" onActivate={preview} />));
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => host.querySelector("a")!.dispatchEvent(key));
    expect(key.defaultPrevented).toBe(false);
    expect(preview).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); host.remove(); }
});
