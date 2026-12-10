// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_CAPABILITIES, type BotConfigView } from "@pibot/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RouterProvider } from "../../router/index.js";
import { BotsSettings } from "./BotsSettings.js";

const routeDecoder = vi.hoisted(() => vi.fn<(segment: string) => string | null>());
vi.mock("../../router/routes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../router/routes.js")>();
  routeDecoder.mockImplementation(actual.decodeRouteId);
  return { ...actual, decodeRouteId: routeDecoder };
});

vi.mock("../../api/index.js", () => ({ api: {
  getBots: async () => ({ bots: [bot] }),
  getModels: async () => ({ models: [] }),
  getHosts: async () => ({ hosts: [] }),
} }));
vi.mock("../../auth/AuthContext.js", () => ({ useAuth: () => ({ profile: null, updateProfile: vi.fn() }) }));
vi.mock("./WakeupsSection.js", () => ({ WakeupsSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bot: BotConfigView = {
  id: "work", name: "工作助手", avatar: null, persona: "测试人设", model: "fake/echo",
  contextBudgetTokens: null, thinkingLevel: null, machine: null, busyMode: "steer", quietHours: null,
  capabilities: DEFAULT_CAPABILITIES, createdAt: 1, updatedAt: 1,
};
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  routeDecoder.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); window.history.replaceState(null, "", "/"); });

it.each(["%", "%E0%A4"])("uses the shared decoder and preserves the unavailable-bot fallback for %s", async (segment) => {
  window.history.replaceState(null, "", `/settings/bots/${segment}`);
  await act(async () => root.render(<RouterProvider><BotsSettings /></RouterProvider>));
  expect(routeDecoder).toHaveBeenCalledWith(segment);
  expect(container.textContent).toContain("助手不存在");
});

it("opens a valid escaped bot id", async () => {
  window.history.replaceState(null, "", "/settings/bots/%77ork");
  await act(async () => root.render(<RouterProvider><BotsSettings /></RouterProvider>));
  expect(routeDecoder).toHaveBeenCalledWith("%77ork");
  expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("测试人设");
});
