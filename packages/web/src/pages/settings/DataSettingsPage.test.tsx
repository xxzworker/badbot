// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { apiMock } = vi.hoisted(() => ({ apiMock: { getSettings: vi.fn(), backup: vi.fn(), setDailyBackup: vi.fn() } }));
vi.mock("../../api/index.js", () => ({ api: apiMock }));
import { DataSettingsPage } from "./DataSettingsPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getSettings.mockResolvedValue({ data: { dataDir: "/data", workspaceDir: "/work", sizeBytes: 0, sessionFiles: 0, dailyBackup: false } });
  apiMock.setDailyBackup.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it("keeps the current daily setting when an earlier backup request completes", async () => {
  let finishBackup: () => void = () => undefined;
  apiMock.backup.mockReturnValue(new Promise((resolve) => { finishBackup = () => resolve({ path: "/backup.tgz", createdAt: 1, sizeBytes: 1 }); }));
  await act(async () => root.render(<DataSettingsPage />));
  await act(async () => [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "备份")?.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
  await act(async () => finishBackup());
  expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("上次：");
});

it("keeps a completed backup when saving the daily setting fails", async () => {
  let failDaily: () => void = () => undefined;
  apiMock.setDailyBackup.mockReturnValue(new Promise((_resolve, reject) => { failDaily = () => reject(new Error("保存失败")); }));
  apiMock.backup.mockResolvedValue({ path: "/backup.tgz", createdAt: 1, sizeBytes: 1 });
  await act(async () => root.render(<DataSettingsPage />));
  await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
  await act(async () => [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "备份")?.click());
  await act(async () => failDaily());
  expect(container.textContent).toContain("上次：");
  expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});
