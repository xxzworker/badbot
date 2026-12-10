// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { RouterProvider } from "../../router/index.js";
import { FeedbackProvider } from "../../ui/index.js";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getBots: vi.fn(),
    getModels: vi.fn(),
    getSettings: vi.fn(),
    getHosts: vi.fn(),
    request: vi.fn(),
  },
}));

vi.mock("../../api/index.js", () => ({
  api: apiMock,
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

vi.mock("../../auth/AuthContext.js", () => ({
  useAuth: () => ({ profile: null, updateProfile: vi.fn() }),
  useOptionalAuth: () => null,
}));

import { BotsSettings } from "./BotsSettings.js";
import { ModelsSettings } from "./ModelsSettings.js";
import { MemorySettingsPage } from "./MemorySettingsPage.js";
vi.mock("../../components/MemorySection.js", () => ({ MemorySection: () => null }));
vi.mock("../../components/SkillsSection.js", () => ({ SkillsSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getHosts.mockResolvedValue({ hosts: [], publicKey: "" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(entry: string, node: React.ReactElement): Promise<string> {
  window.history.replaceState(null, "", entry);
  await act(async () => {
    root.render(
      <RouterProvider>
        <FeedbackProvider>{node}</FeedbackProvider>
      </RouterProvider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container.textContent ?? "";
}

describe("a failed settings load", () => {
  it("does not report that there are no bots when memory settings fail to load", async () => {
    apiMock.getBots.mockRejectedValueOnce(new Error("无法读取助手"));
    const text = await mount("/settings/memory", <MemorySettingsPage />);
    expect(text).toContain("无法读取助手");
    expect(text).not.toContain("还没有助手");
    apiMock.getBots.mockResolvedValue({ bots: [] });
    const retry = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "重试");
    await act(async () => retry?.click());
    expect(apiMock.getBots).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("还没有助手");
  });

  it("replaces the bots empty state with an error card and a retry", async () => {
    apiMock.getBots.mockRejectedValue(new Error("服务器内部错误"));
    apiMock.getModels.mockResolvedValue({ models: [] });

    const text = await mount("/settings/bots", <BotsSettings />);

    expect(text).toContain("加载失败");
    expect(text).toContain("服务器内部错误");
    expect(text).toContain("重试");
    // A fetch that failed is not an empty list: no "还没有助手" and no create guidance.
    expect(text).not.toContain("还没有助手");
    expect(text).not.toContain("新建助手");

    // Retrying loads again instead of reloading the page.
    apiMock.getBots.mockResolvedValue({ bots: [] });
    const retry = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "重试");
    expect(retry).not.toBeUndefined();
    await act(async () => {
      retry?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMock.getBots).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("还没有助手");
  });

  it("disables the models form instead of showing editable defaults", async () => {
    apiMock.getSettings.mockRejectedValue(new Error("服务器内部错误"));
    apiMock.getModels.mockRejectedValue(new Error("服务器内部错误"));
    apiMock.request.mockRejectedValue(new Error("服务器内部错误"));

    const text = await mount("/settings/models", <ModelsSettings />);

    expect(text).toContain("加载失败");
    expect(text).toContain("重试");
    const fieldset = container.querySelector("fieldset");
    expect(fieldset).not.toBeNull();
    // jsdom does not propagate a disabled fieldset to its controls, so assert the wrapper itself and
    // that the form controls live inside it (browsers disable every control in a disabled fieldset).
    expect((fieldset as HTMLFieldSetElement).disabled).toBe(true);
    const selects = [...container.querySelectorAll("select")];
    expect(selects.length).toBeGreaterThan(0);
    expect(selects.every((select) => fieldset?.contains(select) === true)).toBe(true);
  });
});
