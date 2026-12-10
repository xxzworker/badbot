// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { AskUserCard } from "./AskUserCard.js";
import { SecretRequestCard } from "./SecretRequestCard.js";
import { HandoverCard } from "./HandoverCard.js";
import { ApprovalCard } from "./ApprovalCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
  if (!found) throw new Error(`missing button: ${label}`);
  return found;
}

const cases = [
  { name: "question", label: "快的", render: (respond: () => Promise<void>) =>
    <AskUserCard item={{ askId: "a", botId: "b", question: "选哪个？", options: ["快的", "强的"] }} onRespond={respond} /> },
  { name: "secret save", label: "保存", render: (respond: () => Promise<void>) =>
    <SecretRequestCard item={{ secretId: "s", botId: "b", keyName: "PASSWORD" }} onRespond={respond} /> },
  { name: "secret cancellation", label: "取消", render: (respond: () => Promise<void>) =>
    <SecretRequestCard item={{ secretId: "s", botId: "b", keyName: "PASSWORD" }} onRespond={respond} /> },
  { name: "browser handover", label: "弄好了", render: (respond: () => Promise<void>) =>
    <HandoverCard item={{ handoverId: "h", botId: "b", instruction: "登录" }} onOpen={() => {}} onRespond={respond} /> },
  { name: "approval", label: "允许", render: (respond: () => Promise<void>) =>
    <ApprovalCard item={{ approvalId: "p", botId: "b", command: "sudo test", reason: "需要权限" }} onRespond={respond} /> },
];

describe("card response acknowledgement", () => {
  it.each(cases)("keeps $name retryable until acknowledged", async ({ render, label, name }) => {
    let reject = (_error: Error): void => {};
    const response = new Promise<void>((_resolve, rejectResponse) => { reject = rejectResponse; });
    const onRespond = vi.fn(() => response);
    await act(async () => { root.render(render(onRespond)); });
    const input = container.querySelector<HTMLInputElement>("input");
    if (input) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, " pass ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    act(() => { button(label).click(); button(label).click(); });
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(button(label).disabled).toBe(true);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain("已保存");
    expect(container.textContent).not.toContain("已选：");

    await act(async () => { reject(new Error("offline /private/detail")); });
    expect(button(label).disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("提交失败，请重试");
    expect(container.textContent).not.toContain("/private/detail");
    if (input) expect(container.querySelector<HTMLInputElement>("input")?.value).toBe(" pass ");

    onRespond.mockImplementation(async () => {});
    await act(async () => { button(label).click(); });
    expect(onRespond).toHaveBeenCalledTimes(2);
    if (name === "question") expect(container.textContent).toContain("已选：快的");
    if (name === "secret save") expect(container.textContent).toContain("已保存，无需再填");
    if (name === "secret cancellation") expect(container.textContent).toContain("未提供");
  });
});
