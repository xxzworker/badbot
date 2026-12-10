// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_CAPABILITIES, type BotConfigView } from "@pibot/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotSidebar } from "./components/BotSidebar.js";
import { SettingsLayout } from "./pages/settings/SettingsLayout.js";
import { RouterProvider } from "./router/index.js";
import { ROUTES } from "./router/routes.js";
import { FeedbackProvider } from "./ui/index.js";
import { writeUiStyle } from "./utils/uiStyle.js";

vi.mock("./auth/AuthContext.js", () => ({
  useAuth: () => ({ profile: { displayName: "管理员", preferences: { mutedBots: [] } }, updateProfile: vi.fn() }),
}));
vi.mock("./pages/settings/MachinesSection.js", () => ({ MachinesSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const created: BotConfigView = {
  id: "new-bot", name: "新助手", avatar: null, persona: "", model: "fake/echo",
  contextBudgetTokens: null, thinkingLevel: null, machine: null,
  busyMode: "steer", quietHours: null, capabilities: DEFAULT_CAPABILITIES,
  createdAt: 1, updatedAt: 1,
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/bots") && init?.method === "POST") return Response.json(created);
    if (path.endsWith("/bots")) return Response.json({ bots: [] });
    if (path.endsWith("/models")) return Response.json({ models: [] });
    if (path.endsWith("/hosts")) return Response.json({ hosts: [] });
    throw new Error(`Unexpected request: ${path}`);
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find((node) =>
    node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
  );
  expect(button, `Missing button: ${label}`).toBeDefined();
  await act(async () => { button!.click(); });
}

describe("bot creation entrypoints", () => {
  it.each(["sidebar", "settings"] as const)("delivers the HTTP-created bot before navigation from %s", async (entrypoint) => {
    const initialPath = entrypoint === "sidebar" ? "/" : ROUTES.settings.bots;
    window.history.replaceState(null, "", initialPath);
    writeUiStyle("classic");
    const onBotCreated = vi.fn(() => expect(window.location.pathname).toBe(initialPath));
    const pushState = vi.spyOn(window.history, "pushState");
    await act(async () => {
      root.render(
        <RouterProvider><FeedbackProvider>
          {entrypoint === "sidebar" ? (
            <BotSidebar bots={[]} rooms={[]} activeBotId={null} isOpen onBotCreated={onBotCreated}
              onSelectBot={() => undefined} onCloseSidebar={() => undefined} onOpenSearch={() => undefined} />
          ) : <SettingsLayout onBotCreated={onBotCreated} />}
        </FeedbackProvider></RouterProvider>,
      );
    });
    await click("新建助手");
    await click("创建助手");

    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/bots$/), expect.objectContaining({
      method: "POST", body: expect.any(String),
    }));
    expect(onBotCreated).toHaveBeenCalledExactlyOnceWith(created);
    expect(pushState).toHaveBeenCalledExactlyOnceWith(expect.anything(), "", ROUTES.chat(created.id));
    expect(onBotCreated.mock.invocationCallOrder[0]).toBeLessThan(pushState.mock.invocationCallOrder[0]!);
    expect(window.location.pathname).toBe(ROUTES.chat(created.id));
  });
});
