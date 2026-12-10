// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_SECURITY, type SecuritySettings } from "@pibot/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { apiMock } = vi.hoisted(() => ({ apiMock: { getSettings: vi.fn(), updateSecurity: vi.fn(), forgetSecret: vi.fn() } }));
vi.mock("../../api/index.js", () => ({ api: apiMock }));
import { SecuritySettingsPage } from "./SecuritySettingsPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getSettings.mockResolvedValue({ security: DEFAULT_SECURITY, savedSecrets: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it("prevents overlapping rule saves from overwriting each other", async () => {
  let finish: () => void = () => undefined;
  apiMock.updateSecurity.mockImplementation((patch: Partial<SecuritySettings>) => new Promise((resolve) => { finish = () => resolve({ ...DEFAULT_SECURITY, ...patch }); }));
  await act(async () => root.render(<SecuritySettingsPage />));
  await act(async () => container.querySelector<HTMLButtonElement>(".settings-more-toggle")?.click());
  const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
  await act(async () => switches[0]?.click());
  await act(async () => switches[1]?.click());
  const callsWhileSaving = apiMock.updateSecurity.mock.calls.length;
  await act(async () => finish());
  expect(callsWhileSaving).toBe(1);
  await act(async () => switches[1]?.click());
  expect(apiMock.updateSecurity).toHaveBeenCalledTimes(2);
  await act(async () => finish());
});

it("lists saved keys only when there are some, and forgets one", async () => {
  await act(async () => root.render(<SecuritySettingsPage />));
  expect(container.textContent).not.toContain("已保存的密钥");
  act(() => root.unmount());
  root = createRoot(container);
  apiMock.getSettings.mockResolvedValue({
    security: DEFAULT_SECURITY,
    savedSecrets: [{ name: "GITHUB_LOGIN", site: "github.com" }, { name: "NPM_TOKEN" }],
  });
  apiMock.forgetSecret.mockResolvedValue(undefined);
  await act(async () => root.render(<SecuritySettingsPage />));
  expect(container.textContent).toContain("只在 github.com 填写");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="删除密钥 GITHUB_LOGIN"]')?.click());
  expect(apiMock.forgetSecret).toHaveBeenCalledWith("GITHUB_LOGIN");
  expect(container.textContent).not.toContain("GITHUB_LOGIN");
  expect(container.textContent).toContain("NPM_TOKEN");
});
