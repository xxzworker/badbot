// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MemoryListResult, BotView } from "@pibot/protocol";
const requests = vi.hoisted(() => new Map<string, (data: MemoryListResult) => void>());
vi.mock("../api/index.js", () => ({ api: { getMemories: (botId: string) => new Promise<MemoryListResult>((resolve) => requests.set(botId, resolve)) } }));
import { MemorySection } from "./MemorySection.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bots: BotView[] = [{ id: "a", name: "一号", state: "idle", activeJobs: 0 }, { id: "b", name: "二号", state: "idle", activeJobs: 0 }];
function data(botId: string): MemoryListResult {
  return { memories: [{ id: botId, botId, scope: "bot", kind: "note", text: `${botId} 的记忆`, createdAt: 1, updatedAt: 1 }], usage: { userChars: 0, userMax: 1500, botChars: {}, botMax: 2500 } };
}
it("ignores an old bot's memory response after switching bots", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MemorySection botId="a" bots={bots} />));
    await act(async () => root.render(<MemorySection botId="b" bots={bots} />));
    await act(async () => requests.get("b")!(data("b")));
    expect(host.textContent).toContain("b 的记忆");
    await act(async () => requests.get("a")!(data("a")));
    expect(host.textContent).toContain("b 的记忆");
    expect(host.textContent).not.toContain("a 的记忆");
  } finally { act(() => root.unmount()); host.remove(); requests.clear(); }
});
