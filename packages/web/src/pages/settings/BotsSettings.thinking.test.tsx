// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_CAPABILITIES, THINKING_LEVELS, type BotConfigView } from "@pibot/protocol";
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
async function mount() {
  await act(async () => {
    root.render(<RouterProvider><FeedbackProvider><BotsSettings /></FeedbackProvider></RouterProvider>);
  });
}
function select(): HTMLSelectElement {
  const node = container.querySelector<HTMLSelectElement>('select[aria-label="助手思考程度"]');
  if (!node) throw new Error("Missing thinking selector");
  return node;
}
async function saveLevel(value: string) {
  await act(async () => {
    select().value = value;
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
  const save = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "保存");
  expect(save).toBeDefined();
  await act(async () => { save?.click(); });
}

describe("per-bot thinking setting", () => {
  it("shows an unavailable bot for a malformed encoded id without crashing settings", async () => {
    window.history.replaceState(null, "", "/settings/bots/%");
    await mount();
    expect(container.textContent).toContain("助手不存在");
  });

  it("keeps unsaved edits when the work computer saves immediately", async () => {
    apiMock.getHosts.mockResolvedValue({ hosts: [{ id: "remote", name: "远程" }] });
    await mount();
    const name = container.querySelector<HTMLInputElement>('[aria-label="助手名称"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "新名字");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      select().value = "high";
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const machine = container.querySelector<HTMLSelectElement>('[aria-label="在哪台电脑上干活"]')!;
      machine.value = "remote";
      machine.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(name.value).toBe("新名字");
    expect(select().value).toBe("high");
    expect(container.textContent).toContain("有未保存的更改");
    const save = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "保存");
    await act(async () => { save?.click(); });
    expect(apiMock.updateBot).toHaveBeenLastCalledWith("main", expect.objectContaining({ name: "新名字", thinkingLevel: "high", machine: "remote" }));
  });

  it("defaults to the global level and saves or clears a bot override", async () => {
    await mount();
    expect(select().value).toBe("");
    expect([...select().options].map((option) => option.value)).toEqual(["", ...THINKING_LEVELS]);
    await saveLevel("high");
    expect(apiMock.updateBot).toHaveBeenLastCalledWith("main", expect.objectContaining({ thinkingLevel: "high" }));
    expect(select().value).toBe("high");
    await saveLevel("");
    expect(apiMock.updateBot).toHaveBeenLastCalledWith("main", expect.objectContaining({ thinkingLevel: null }));
    expect(select().value).toBe("");
  });

  it("shows a saved override when opening the detail page", async () => {
    apiMock.getBots.mockResolvedValue({ bots: [{ ...bot, thinkingLevel: "max" }] });
    await mount();
    expect(select().value).toBe("max");
    expect(apiMock.updateBot).not.toHaveBeenCalled();
  });
});
