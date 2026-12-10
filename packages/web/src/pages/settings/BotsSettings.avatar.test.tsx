// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_CAPABILITIES, type BotConfigView } from "@pibot/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouterProvider } from "../../router/index.js";
import { FeedbackProvider } from "../../ui/index.js";

const { apiMock } = vi.hoisted(() => ({
  apiMock: { getBots: vi.fn(), getModels: vi.fn(), getHosts: vi.fn(), updateBot: vi.fn() },
}));
vi.mock("../../api/index.js", () => ({
  api: apiMock,
  ApiRequestError: class extends Error { status = 500; },
}));
vi.mock("../../auth/AuthContext.js", () => ({
  useAuth: () => ({ profile: null, updateProfile: vi.fn() }),
}));
vi.mock("./WakeupsSection.js", () => ({ WakeupsSection: () => null }));
import { BotsSettings } from "./BotsSettings.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: BotConfigView = {
  id: "main", name: "管家", avatar: null, persona: "", model: "fake/echo",
  contextBudgetTokens: null, thinkingLevel: null, machine: null,
  busyMode: "steer", quietHours: null, capabilities: DEFAULT_CAPABILITIES,
  createdAt: 1, updatedAt: 1,
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getBots.mockResolvedValue({ bots: [bot] });
  apiMock.getModels.mockResolvedValue({ models: [] });
  apiMock.getHosts.mockResolvedValue({ hosts: [] });
  apiMock.updateBot.mockImplementation(async (_id: string, patch: Partial<BotConfigView>) => ({ ...bot, ...patch }));
  window.history.replaceState(null, "", "/settings/bots/main");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

describe("legacy bot avatar", () => {
  it("selects the id-based default shape and keeps it when changing only the color", async () => {
    await act(async () => {
      root.render(<RouterProvider><FeedbackProvider><BotsSettings /></FeedbackProvider></RouterProvider>);
    });

    expect(button("选择头像 星芒").getAttribute("aria-pressed")).toBe("true");
    expect(button("选择头像 六边形").getAttribute("aria-pressed")).toBe("false");
    expect(apiMock.updateBot).not.toHaveBeenCalled();

    await act(async () => { button("星空蔚蓝").click(); });
    expect(button("选择头像 星芒").getAttribute("aria-pressed")).toBe("true");
    expect(button("星空蔚蓝").getAttribute("aria-pressed")).toBe("true");
    await act(async () => { button("保存").click(); });
    expect(apiMock.updateBot).toHaveBeenCalledWith("main", expect.objectContaining({ avatar: "mascot:star:#2563eb" }));
  });
});
