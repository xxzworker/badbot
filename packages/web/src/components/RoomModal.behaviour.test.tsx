// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BotView } from "@pibot/protocol";
vi.mock("../ui/Modal.js", () => ({ Modal: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => <div>{children}{footer}</div> }));
import { RoomModal } from "./RoomModal.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bots: BotView[] = ["一号", "二号", "三号"].map((name, i) => ({ id: `b${i}`, name, state: "idle", activeJobs: 0 }));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
function render(list: BotView[]): void {
  act(() => root.render(<RoomModal open mode="create" bots={list} onClose={() => {}} onSubmit={async () => {}} />));
}
it("keeps the room draft when live bot updates arrive", () => {
  render(bots);
  const name = container.querySelector<HTMLInputElement>('input[placeholder="一号、二号、三号"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "我的群聊");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[2]!.click());
  render(bots.map((bot, index) => index === 0 ? { ...bot, state: "running" } : bot));
  expect(name.value).toBe("我的群聊");
  expect(container.querySelectorAll('[aria-checked="true"]')).toHaveLength(2);
});

it("submits an empty topic when existing rules are cleared", async () => {
  const onSubmit = vi.fn(async () => {});
  act(() => root.render(<RoomModal open mode="edit" bots={bots} initialRoom={{
    id: "r", name: "测试群", avatar: null, memberIds: ["b0", "b1"], adminId: "b0",
    topic: "已有规则", createdAt: 1, updatedAt: 1,
  }} onClose={() => {}} onSubmit={onSubmit} />));
  const topic = container.querySelector("textarea")!;
  expect(topic.value).toBe("已有规则");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(topic, "");
    topic.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ topic: "" }));
});
