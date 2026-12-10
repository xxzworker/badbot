// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiRequestError } from "../api/index.js";
import { LoginPage } from "./LoginPage.js";

const { loginMock } = vi.hoisted(() => ({ loginMock: vi.fn() }));
vi.mock("../auth/AuthContext.js", () => ({
  useAuth: () => ({ login: loginMock, passwordless: false }),
}));

vi.mock("../router/index.js", () => ({
  useNavigate: () => vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("LoginPage", () => {
  it("states the product name once: the brand line, not the heading", () => {
    const markup = renderToStaticMarkup(<LoginPage />);

    expect(markup).toContain('<span class="auth-brand-mark"');
    expect(markup).toContain("<span>BadBot</span>");
    expect(markup).toContain("<h1>登录</h1>");
    expect(markup).not.toContain("登录 BadBot");
  });

  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      act(() => root?.unmount());
      root = undefined;
    }
    document.body.replaceChildren();
    vi.clearAllMocks();
  });

  it("keeps the password and sends the TOTP code after the server requests it", async () => {
    loginMock
      .mockRejectedValueOnce(new ApiRequestError(401, { code: "totp_required", message: "请输入验证码" }))
      .mockRejectedValueOnce(new ApiRequestError(401, { code: "bad_totp", message: "验证码不正确" }))
      .mockResolvedValue(undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root?.render(<LoginPage />));
    const password = container.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!;
    const form = container.querySelector("form")!;
    const setInput = (input: HTMLInputElement, value: string): void => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => setInput(password, "correcthorse"));
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(loginMock).toHaveBeenCalledWith("correcthorse", undefined);
    expect(container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')).not.toBeNull();

    const code = container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await act(async () => setInput(code, "123456"));
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(loginMock).toHaveBeenLastCalledWith("correcthorse", "123456");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("验证码不正确");
    expect(password.closest(".ui-field")?.classList.contains("is-invalid")).toBe(false);
    expect(code.closest(".ui-field")?.classList.contains("is-invalid")).toBe(true);
    expect(password.value).toBe("correcthorse");
  });
});
