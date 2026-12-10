// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { RouterProvider } from "../../router/index.js";

vi.mock("../../api/index.js", () => ({ api: {}, ApiRequestError: class extends Error {} }));
vi.mock("../../auth/AuthContext.js", () => ({
  useAuth: () => ({ profile: { displayName: "管理员" } }),
}));
vi.mock("./SettingsPages.js", () => ({
  AccountSettingsPage: () => null,
  GeneralSettingsPage: () => <div>常规设置页</div>,
  ProfileSettingsPage: () => null,
  UsageSettingsPage: () => null,
}));
vi.mock("./ModelsSettings.js", () => ({ ModelsSettings: () => null }));
vi.mock("./ChannelsSettingsPage.js", () => ({ ChannelsSettingsPage: () => null }));
vi.mock("./McpSettingsPage.js", () => ({ McpSettingsPage: () => null }));
vi.mock("./BotsSettings.js", () => ({ BotsSettings: () => <div>助手列表页</div> }));
vi.mock("./MachinesSettingsPage.js", () => ({ MachinesSettingsPage: () => <div>远程电脑独立页</div> }));
vi.mock("./SecuritySettingsPage.js", () => ({ SecuritySettingsPage: () => null }));
vi.mock("./DataSettingsPage.js", () => ({ DataSettingsPage: () => null }));
vi.mock("./MemorySettingsPage.js", () => ({ MemorySettingsPage: () => null }));

import { SettingsLayout } from "./SettingsLayout.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;

beforeEach(() => {
  window.history.replaceState(null, "", "/settings/general");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The layer is a sibling of the app it covers, exactly as App renders it.
  opener = document.createElement("button");
  opener.textContent = "打开设置";
  document.body.appendChild(opener);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  opener.remove();
});

function mountLayer(onClose: () => void): void {
  act(() => {
    root.render(
      <RouterProvider>
        <button type="button">侧边栏</button>
        <SettingsLayout onClose={onClose} />
      </RouterProvider>,
    );
  });
}

describe("settings layer", () => {
  it("is a modal dialog and takes the focus away from the page it covers", () => {
    mountLayer(vi.fn());

    const panel = container.querySelector<HTMLElement>(".settings-modal-panel");
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("role")).toBe("dialog");
    expect(panel?.getAttribute("aria-modal")).toBe("true");
    // Typing must reach the settings page, not the composer behind the layer.
    expect(document.activeElement).toBe(panel);
  });

  it("marks the page behind it inert while it is open", () => {
    mountLayer(vi.fn());

    const sibling = container.querySelector("button");
    expect(sibling?.hasAttribute("inert")).toBe(true);

    act(() => root.unmount());
    expect(sibling?.hasAttribute("inert")).toBe(false);
    root = createRoot(container); // afterEach unmounts again
  });

  it("hands the focus back to the control that opened it when it closes", () => {
    opener.focus();
    expect(document.activeElement).toBe(opener);

    mountLayer(vi.fn());
    expect(document.activeElement).not.toBe(opener);

    act(() => root.unmount());
    expect(document.activeElement).toBe(opener);
    root = createRoot(container); // afterEach unmounts again
  });

  it("exposes 远程电脑 as its own settings tab separate from 助手", () => {
    window.history.replaceState(null, "", "/settings/machines");
    mountLayer(vi.fn());

    const navLinks = Array.from(container.querySelectorAll<HTMLAnchorElement>(".settings-nav-item"));
    const machinesNav = navLinks.find((el) => el.getAttribute("href") === "/settings/machines");
    expect(machinesNav?.textContent?.trim()).toBe("远程电脑");
    expect(machinesNav?.classList.contains("is-active")).toBe(true);
    expect(container.textContent).toContain("远程电脑独立页");
    expect(container.textContent).not.toContain("助手列表页");
  });

  it("does not repeat an item label as its own group heading", () => {
    mountLayer(vi.fn());

    const groups = Array.from(container.querySelectorAll(".settings-nav-group"));
    for (const group of groups) {
      const heading = group.querySelector(".settings-nav-group__label")?.textContent?.trim();
      if (!heading) continue;
      const items = Array.from(group.querySelectorAll(".settings-nav-item")).map((el) => el.textContent?.trim());
      expect(items).not.toContain(heading);
    }
  });
});
