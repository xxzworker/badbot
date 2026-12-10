// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { apiMock, authMock } = vi.hoisted(() => ({
  apiMock: { getModels: vi.fn(), getSettings: vi.fn(), updateProvider: vi.fn(), testProvider: vi.fn() },
  authMock: { setup: vi.fn(), finishSetupFlow: vi.fn(), updateProfile: vi.fn(), profile: null },
}));
vi.mock("../api/index.js", () => ({ api: apiMock }));
vi.mock("../auth/AuthContext.js", () => ({ useAuth: () => authMock }));
vi.mock("../router/index.js", () => ({ useNavigate: () => vi.fn() }));
import { SetupPage } from "./SetupPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getModels.mockRejectedValueOnce(new Error("读取配置失败")).mockResolvedValue({ models: [] });
  apiMock.getSettings.mockResolvedValue({ providers: [] });
  authMock.setup.mockResolvedValue(undefined);
  authMock.updateProfile.mockResolvedValue(undefined);
  apiMock.updateProvider.mockResolvedValue(undefined);
  apiMock.testProvider.mockResolvedValue({ ok: true, message: "连接成功" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it.each([true, false])("retries config loading after account setup (skipAccount=%s)", async (skipAccount) => {
  await act(async () => root.render(<SetupPage setupAllowedHere skipAccount={skipAccount} />));
  if (!skipAccount) {
    await act(async () => {
      for (const input of container.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "long-password");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(authMock.setup).toHaveBeenCalledTimes(1);
  }
  expect(container.textContent).toContain("读取配置失败");
  const retry = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "重试");
  expect(retry).toBeDefined();
  await act(async () => retry?.click());
  expect(container.textContent).toContain("选一个顺眼的外观");
  expect(apiMock.getModels).toHaveBeenCalledTimes(2);
  expect(authMock.setup).toHaveBeenCalledTimes(skipAccount ? 0 : 1);
});

it("allows a custom local model without an API key during onboarding", async () => {
  apiMock.getModels.mockReset().mockResolvedValue({ models: [] });
  apiMock.getSettings.mockResolvedValue({ providers: [{ id: "custom", kind: "chat", name: "自定义", apiKeySet: false, apiKeyFromEnv: false }] });
  await act(async () => root.render(<SetupPage setupAllowedHere skipAccount />));
  await act(async () => [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "继续")?.click());
  await act(async () => {
    const fields = [...container.querySelectorAll<HTMLInputElement>(".auth-provider-form input")];
    for (const [input, value] of [[fields[1]!, "http://localhost:11434/v1"], [fields[2]!, "qwen"]] as const) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await act(async () => [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "测试并保存")?.click());
  expect(apiMock.updateProvider).toHaveBeenCalledWith("custom", { baseUrl: "http://localhost:11434/v1", model: "qwen" });
  expect(apiMock.testProvider).toHaveBeenCalledWith("custom");
});

it("ignores a connection test result after choosing another provider", async () => {
  apiMock.getModels.mockReset().mockResolvedValue({ models: [] });
  apiMock.getSettings.mockResolvedValue({ providers: ["first", "second"].map((id) => ({ id, kind: "chat", name: id, apiKeySet: false, apiKeyFromEnv: false })) });
  let finishTest: () => void = () => undefined;
  apiMock.testProvider.mockReturnValueOnce(new Promise((resolve) => { finishTest = () => resolve({ ok: true, message: "连接成功" }); }));
  await act(async () => root.render(<SetupPage setupAllowedHere skipAccount />));
  await act(async () => [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "继续")?.click());
  await act(async () => {
    const input = container.querySelector<HTMLInputElement>('.auth-provider-form input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "test-key");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "测试并保存")?.click());
  await act(async () => {
    const select = container.querySelector("select")!;
    select.value = "second";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  apiMock.getModels.mockResolvedValue({ models: [{ id: "first/model", name: "旧服务的模型", provider: "first" }] });
  await act(async () => finishTest());
  expect(container.querySelector("select")?.value).toBe("second");
  expect(container.querySelector(".auth-default-model")).toBeNull();
});
