// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
vi.mock("../api/index.js", () => ({ api: { getSkills: async () => ({ skills: [] }) } }));
import { ChatInput } from "./ChatInput.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(botId: string, onSend: () => Promise<boolean>): Promise<void> {
  await act(async () => {
    root.render(<ChatInput botId={botId} botState="idle" onDraftChange={() => {}} onSend={onSend} onAbort={() => {}} />);
  });
}
function textarea(): HTMLTextAreaElement {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("missing composer");
  return element;
}
function type(value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea(), value);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function send(): void {
  act(() => { container.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')?.click(); });
}

it("retains the answer and draft on rejection, then clears only after a successful retry", async () => {
  let reject = (_error: Error): void => {};
  const response = new Promise<boolean>((_resolve, rejectResponse) => { reject = rejectResponse; });
  const onSend = vi.fn(() => response);
  await render("a", onSend);
  type("回答内容");
  send();
  expect(textarea().value).toBe("回答内容");
  expect(localStorage.getItem("pibot_draft_a")).toBe("回答内容");
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  act(() => { textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(onSend).toHaveBeenCalledTimes(1);
  await act(async () => { reject(new Error("offline")); });
  expect(textarea().value).toBe("回答内容");
  expect(localStorage.getItem("pibot_draft_a")).toBe("回答内容");
  onSend.mockImplementation(async () => true);
  await act(async () => { send(); });
  expect(textarea().value).toBe("");
  expect(localStorage.getItem("pibot_draft_a")).toBeNull();
});

it("does not clear another conversation when an old answer is acknowledged", async () => {
  let resolve = (_accepted: boolean): void => {};
  const response = new Promise<boolean>((resolveResponse) => { resolve = resolveResponse; });
  const onSend = () => response;
  await render("a", onSend);
  type("甲的回答");
  send();
  expect(textarea().value).toBe("甲的回答");
  await render("b", onSend);
  type("乙的草稿");
  await act(async () => { resolve(true); });
  expect(textarea().value).toBe("乙的草稿");
  expect(localStorage.getItem("pibot_draft_b")).toBe("乙的草稿");
  expect(localStorage.getItem("pibot_draft_a")).toBeNull();
});
