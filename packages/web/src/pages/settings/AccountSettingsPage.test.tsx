// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getSessions: vi.fn(),
    getTokens: vi.fn(),
    getTotpStatus: vi.fn(),
    enrollTotp: vi.fn(),
    enableTotp: vi.fn(),
    disableTotp: vi.fn(),
    createToken: vi.fn(),
  },
}));
vi.mock("../../api/index.js", () => ({ api: apiMock }));
vi.mock("../../auth/AuthContext.js", () => ({ useAuth: () => ({ profile: null }) }));
import { AccountSettingsPage } from "./AccountSettingsPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  apiMock.getSessions.mockResolvedValue({ sessions: [] });
  apiMock.getTokens.mockResolvedValue({ tokens: [] });
  apiMock.getTotpStatus.mockResolvedValue({ enabled: false });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

function setInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonWithText(text: string, occurrence = 0): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
    (button) => button.textContent?.trim() === text,
  );
  const button = buttons[occurrence];
  if (button === undefined) throw new Error(`button not found: ${text} (${occurrence})`);
  return button;
}

it("creates only one token when the form is submitted twice before the response", async () => {
  let finish: () => void = () => undefined;
  apiMock.createToken.mockReturnValue(new Promise((resolve) => { finish = () => resolve({ token: "full-secret", view: { id: "t1", label: "脚本", prefix: "token", createdAt: 1 } }); }));
  await act(async () => root.render(<AccountSettingsPage />));
  await act(async () => {
    const input = container.querySelector<HTMLInputElement>('[aria-label="令牌用途"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "脚本");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    const form = container.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    finish();
  });
  expect(apiMock.createToken).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("full-secret");
});

it("enables two-step verification after showing the QR code and grouped secret", async () => {
  apiMock.getTotpStatus.mockResolvedValueOnce({ enabled: false }).mockResolvedValue({ enabled: true });
  apiMock.enrollTotp.mockResolvedValue({
    uri: "otpauth://totp/BadBot:owner?secret=ABCDEFGHIJKLMNOP",
    secret: "ABCDEFGHIJKLMNOP",
    qrSvg: "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"8\" height=\"8\"/></svg>",
  });
  apiMock.enableTotp.mockResolvedValue(undefined);
  await act(async () => root.render(<AccountSettingsPage />));

  await act(async () => buttonWithText("开启两步验证").click());
  await act(async () => setInput(container.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "correcthorse"));
  await act(async () => buttonWithText("继续").click());

  expect(apiMock.enrollTotp).toHaveBeenCalledWith({ currentPassword: "correcthorse" });
  expect(container.querySelector('img[alt="两步验证二维码"]')).not.toBeNull();
  expect(container.textContent).toContain("ABCD EFGH IJKL MNOP");
  await act(async () => setInput(container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456"));
  await act(async () => buttonWithText("确认开启").click());

  expect(apiMock.enableTotp).toHaveBeenCalledWith({ currentPassword: "correcthorse", code: "123456" });
  expect(container.textContent).toContain("已开启");
});

it("requires both the current password and code to disable two-step verification", async () => {
  apiMock.getTotpStatus.mockResolvedValue({ enabled: true });
  apiMock.disableTotp.mockResolvedValue(undefined);
  await act(async () => root.render(<AccountSettingsPage />));

  await act(async () => buttonWithText("关闭两步验证").click());
  await act(async () => buttonWithText("关闭两步验证", 1).click());
  expect(apiMock.disableTotp).not.toHaveBeenCalled();
  expect(container.textContent).toContain("请输入当前密码");

  await act(async () => setInput(container.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "correcthorse"));
  await act(async () => buttonWithText("关闭两步验证", 1).click());
  expect(apiMock.disableTotp).not.toHaveBeenCalled();
  expect(container.textContent).toContain("请输入验证码");

  await act(async () => setInput(container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456"));
  await act(async () => buttonWithText("关闭两步验证", 1).click());
  expect(apiMock.disableTotp).toHaveBeenCalledWith({ currentPassword: "correcthorse", code: "123456" });
  expect(container.textContent).toContain("未开启");
});
