// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackProvider } from "../../ui/index.js";

const { apiMock } = vi.hoisted(() => ({ apiMock: { getMcpServers: vi.fn(), getMcpPresets: vi.fn(), request: vi.fn() } }));
vi.mock("../../api/index.js", () => ({ api: apiMock, ApiRequestError: class extends Error { status = 500; } }));
import { McpSettingsPage } from "./McpSettingsPage.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getMcpServers.mockResolvedValue({ servers: [] });
  apiMock.getMcpPresets.mockResolvedValue({ presets: [] });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});
async function mount() {
  await act(async () => root.render(<FeedbackProvider><McpSettingsPage /></FeedbackProvider>));
}
function button(label: string): HTMLButtonElement {
  const node = [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
  if (!node) throw new Error(`Missing button: ${label}`);
  return node;
}

describe("MCP settings", () => {
  it("shows a failed server load and retries instead of reporting an empty list", async () => {
    apiMock.getMcpServers.mockRejectedValueOnce(new Error("读取连接器失败"));
    await mount();
    expect(container.textContent).toContain("读取连接器失败");
    expect(container.textContent).not.toContain("还没有连接器");
    expect(container.textContent).not.toContain("添加连接器");
    await act(async () => button("重试").click());
    expect(apiMock.getMcpServers).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("还没有连接器");
  });

  it("keeps focus while typing an environment variable name", async () => {
    await mount();
    await act(async () => button("添加连接器").click());
    const input = container.querySelector<HTMLInputElement>('[aria-label="环境变量名 1"]')!;
    input.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "T");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.activeElement).toBe(input);
    expect(container.querySelector('[aria-label="环境变量名 1"]')).toBe(input);
  });

  it("calls the pairs request headers for a remote server", async () => {
    await mount();
    await act(async () => button("添加连接器").click());
    await act(async () => button("远程地址").click());
    expect(container.textContent).toContain("请求头");
    expect(container.querySelector('[aria-label="请求头名 1"]')?.getAttribute("placeholder")).toBe("例如 Authorization");
    expect(container.querySelector('[aria-label="环境变量名 1"]')).toBeNull();
  });
});
