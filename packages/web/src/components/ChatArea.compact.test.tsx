// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotView } from "@pibot/protocol";
import type { ChatMessage } from "../types.js";
import { ChatArea } from "./ChatArea.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bots: BotView[] = [{ id: "b", name: "管家", state: "idle", activeJobs: 0 }];
const messages: ChatMessage[] = [
  { id: "u1", botId: "b", role: "user", text: "很长的问题", createdAt: 1 },
  { id: "a1", botId: "b", role: "assistant", text: "很长的回答", createdAt: 2 },
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  // A frame comes after the current task, far enough on that any glide lands in one.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now() + 10_000), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const frames = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

it("brings the list down to the 正在压缩 line when the owner compacts from further up", async () => {
  const onCompactContext = vi.fn();
  act(() => root.render(
    <ChatArea
      activeBot={bots[0]!} bots={bots} loading={false} hasMoreHistory={false} loadingEarlier={false}
      onLoadEarlier={() => undefined} messages={messages} toolsMap={{}} jobs={[]} approvals={[]} asks={[]}
      secretRequests={[]} silentTurns={[]} plan={null} wakeups={[]} connectionStatus="connected"
      streamingMessageId={null} showSilentHistory={false} presence={{ kind: "idle", since: 1 }}
      onToggleSilentHistory={() => undefined} onToggleSidebar={() => undefined} onCompactContext={onCompactContext}
      onSend={() => true} onAbort={() => undefined} onStopJob={async () => undefined}
      onRespondApproval={async () => undefined} onRespondAsk={async () => undefined}
      onRespondSecret={async () => undefined} onOpenLightbox={() => undefined} onReconnect={() => undefined}
      onDraftChange={() => undefined}
    />,
  ));
  const list = container.querySelector<HTMLElement>(".chat-messages-scroll")!;
  let top = 0;
  Object.defineProperties(list, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, 1600)); } },
  });
  await frames();
  // A little up to read the last answer again: no longer following.
  act(() => {
    top = 1480;
    list.dispatchEvent(new Event("scroll"));
  });
  await frames();
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="管家 更多操作"]')!.click());
  const compact = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith("压缩上下文"));
  act(() => compact!.click());
  expect(onCompactContext).toHaveBeenCalledTimes(1);
  await frames();
  expect(top).toBe(1600);
});

it("keeps 压缩上下文 enabled while running, and shows 等待压缩 / 压缩中 status", () => {
  const onCompactContext = vi.fn();
  const baseProps = {
    activeBot: { ...bots[0]!, state: "running" as const },
    bots,
    loading: false,
    hasMoreHistory: false,
    loadingEarlier: false,
    onLoadEarlier: () => undefined,
    messages,
    toolsMap: {},
    jobs: [],
    approvals: [],
    asks: [],
    secretRequests: [],
    silentTurns: [],
    plan: null,
    wakeups: [],
    connectionStatus: "connected" as const,
    streamingMessageId: null,
    showSilentHistory: false,
    onToggleSilentHistory: () => undefined,
    onToggleSidebar: () => undefined,
    onCompactContext,
    onSend: () => true,
    onAbort: () => undefined,
    onStopJob: async () => undefined,
    onRespondApproval: async () => undefined,
    onRespondAsk: async () => undefined,
    onRespondSecret: async () => undefined,
    onOpenLightbox: () => undefined,
    onReconnect: () => undefined,
    onDraftChange: () => undefined,
  };

  // Running tool: compact button is enabled and clickable.
  act(() => root.render(<ChatArea {...baseProps} presence={{ kind: "working", label: "正在运行 bash", since: 1 }} />));
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="管家 更多操作"]')!.click());
  const compact = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith("压缩上下文"));
  expect(compact).toBeDefined();
  expect(compact!.disabled).toBe(false);
  act(() => compact!.click());
  expect(onCompactContext).toHaveBeenCalledTimes(1);

  // Pending while waiting for the running tool to finish: disabled with 等待压缩… and visible in header + status line.
  act(() => root.unmount());
  root = createRoot(container);
  act(() => root.render(<ChatArea {...baseProps} compactPending presence={{ kind: "working", label: "正在运行 bash", since: 1 }} />));
  expect(container.querySelector(".chat-header-subtitle")?.textContent).toContain("等待压缩");
  expect(container.querySelector(".activity-line-text")?.textContent).toContain("等待压缩");
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="管家 更多操作"]')!.click());
  const waitingBtn = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.includes("等待压缩"));
  expect(waitingBtn?.disabled).toBe(true);

  // Actively compacting: disabled with 压缩中… and 正在压缩 activity line.
  act(() => root.unmount());
  root = createRoot(container);
  act(() => root.render(<ChatArea {...baseProps} presence={{ kind: "working", label: "正在压缩", since: 1 }} />));
  expect(container.querySelector(".activity-line-text")?.textContent).toBe("正在压缩");
  expect(container.querySelector(".chat-header-subtitle")?.textContent).toBe("正在压缩");
  expect(container.querySelector(".chat-status-dot.is-busy")).not.toBeNull();
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="管家 更多操作"]')!.click());
  const compactingBtn = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.includes("压缩中"));
  expect(compactingBtn?.disabled).toBe(true);
});
