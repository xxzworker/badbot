// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { apiMock } = vi.hoisted(() => ({ apiMock: { getHook: vi.fn(), createHook: vi.fn() } }));
vi.mock("../../api/index.js", () => ({ api: apiMock }));
import { WebhookSection } from "./WebhookSection.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getHook.mockResolvedValue({ configured: false });
  apiMock.createHook.mockResolvedValue({ view: { configured: true, prefix: "token-a" }, token: "secret-for-a" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
async function render(botId: string) {
  await act(async () => root.render(<WebhookSection botId={botId} />));
}

it("does not show the previous bot's full token beside another bot's URL", async () => {
  await render("a");
  await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
  expect(container.textContent).toContain("secret-for-a");
  apiMock.getHook.mockResolvedValue({ configured: true, prefix: "token-b" });
  await render("b");
  expect(container.textContent).toContain("/hooks/b");
  expect(container.textContent).not.toContain("secret-for-a");
});

it("ignores an old bot's hook response after the new bot has loaded", async () => {
  let resolveOld: (value: { configured: boolean; prefix: string }) => void = () => undefined;
  apiMock.getHook.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
  await render("a");
  apiMock.getHook.mockResolvedValue({ configured: true, prefix: "token-b" });
  await render("b");
  await act(async () => resolveOld({ configured: true, prefix: "token-a" }));
  expect(container.textContent).toContain("token-b");
  expect(container.textContent).not.toContain("token-a");
});
