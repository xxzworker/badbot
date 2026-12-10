// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MessageAttachments } from "./MessageAttachments.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("opens a focused image attachment with Enter", () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  try {
    act(() => root.render(<MessageAttachments attachments={[{ kind: "image", url: "/media/a.png" }]} onOpenLightbox={open} />));
    act(() => host.querySelector('[role="button"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(open).toHaveBeenCalledWith("/media/a.png", ["/media/a.png"], [{ kind: "image", url: "/media/a.png" }]);
  } finally { act(() => root.unmount()); host.remove(); }
});
