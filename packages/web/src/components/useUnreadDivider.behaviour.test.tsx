// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useUnreadDivider } from "./useUnreadDivider.js";
import type { ChatMessage } from "../types.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const messages: ChatMessage[] = [{ id: "m", botId: "b", role: "assistant", text: "你好", createdAt: 1 }];
function Divider({ loaded }: { loaded: boolean }) {
  const { anchorKey, clear } = useUnreadDivider({ resetKey: "b", messages: loaded ? messages : [], isScrolledUp: false, unreadCount: 0, openedAnchorKey: loaded ? "m" : null });
  return <button onClick={clear}>{anchorKey ?? "无"}</button>;
}
it.each([true, false])("shows the initial unread divider with cached history: %j", (cached) => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(<Divider loaded={cached} />));
    act(() => root.render(<Divider loaded />));
    expect(host.textContent).toBe("m");
    act(() => host.querySelector("button")!.click());
    act(() => root.render(<Divider loaded />));
    expect(host.textContent).toBe("无");
  } finally { act(() => root.unmount()); host.remove(); }
});
