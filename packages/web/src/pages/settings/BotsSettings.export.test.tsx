// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_CAPABILITIES, type BotConfigView } from "@pibot/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouterProvider } from "../../router/index.js";
import { FeedbackProvider } from "../../ui/index.js";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getBots: vi.fn(),
    getModels: vi.fn(),
    getHosts: vi.fn(),
    exportBot: vi.fn(),
  },
}));
vi.mock("../../api/index.js", () => ({
  api: apiMock,
  ApiRequestError: class extends Error { status = 500; },
}));
vi.mock("../../auth/AuthContext.js", () => ({
  useAuth: () => ({ profile: null, updateProfile: vi.fn() }),
}));
vi.mock("./WakeupsSection.js", () => ({ WakeupsSection: () => null }));
vi.mock("./WebhookSection.js", () => ({ WebhookSection: () => null }));
import { BotsSettings } from "./BotsSettings.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: BotConfigView = {
  id: "main",
  name: "管家",
  avatar: null,
  persona: "",
  model: "fake/echo",
  contextBudgetTokens: null,
  thinkingLevel: null,
  machine: null,
  busyMode: "steer",
  quietHours: null,
  capabilities: DEFAULT_CAPABILITIES,
  createdAt: 1,
  updatedAt: 1,
};

let container: HTMLDivElement;
let root: Root;
const createObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const revokeObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

function restoreUrlProp(name: "createObjectURL" | "revokeObjectURL", desc: PropertyDescriptor | undefined) {
  if (desc) Object.defineProperty(URL, name, desc);
  else Reflect.deleteProperty(URL, name);
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getBots.mockResolvedValue({ bots: [bot] });
  apiMock.getModels.mockResolvedValue({ models: [] });
  apiMock.getHosts.mockResolvedValue({ hosts: [] });
  window.history.replaceState(null, "", "/settings/bots/main");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
  restoreUrlProp("createObjectURL", createObjectUrlDesc);
  restoreUrlProp("revokeObjectURL", revokeObjectUrlDesc);
  vi.restoreAllMocks();
});

async function openMoreSection() {
  await act(async () => {
    root.render(<RouterProvider><FeedbackProvider><BotsSettings /></FeedbackProvider></RouterProvider>);
  });
  const more = [...container.querySelectorAll("button")].find((node) => node.textContent?.includes("更多设置"));
  expect(more).toBeDefined();
  await act(async () => { more?.click(); });
}

function exportButton(): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === "导出");
  if (!found) throw new Error("Missing export button");
  return found;
}

describe("bot chat export", () => {
  it("downloads markdown named after the bot when clicking 导出", async () => {
    apiMock.exportBot.mockResolvedValue("# 管家");
    const blobs: Blob[] = [];
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        blobs.push(blob);
        return "blob:export";
      }),
    });
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeSpy });
    const downloads: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, download: this.download });
    });

    await openMoreSection();
    await act(async () => { exportButton().click(); });

    expect(apiMock.exportBot).toHaveBeenCalledWith("main");
    expect(downloads).toEqual([{ href: "blob:export", download: "管家-聊天记录.md" }]);
    expect(blobs).toHaveLength(1);
    expect(blobs[0]?.type).toBe("text/markdown;charset=utf-8");
    expect(new TextDecoder().decode(await blobs[0]!.arrayBuffer())).toBe("# 管家");
    expect(revokeSpy).toHaveBeenCalledWith("blob:export");
  });

  it("shows an error toast when export fails", async () => {
    const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((node) => node.textContent);
    apiMock.exportBot.mockRejectedValue("network down");

    await openMoreSection();
    await act(async () => { exportButton().click(); });

    expect(alerts()).toEqual(["导出失败"]);

    apiMock.exportBot.mockRejectedValue(new Error("读取记录失败"));
    await act(async () => { exportButton().click(); });

    expect(alerts()).toEqual(["导出失败", "读取记录失败"]);
  });
});
