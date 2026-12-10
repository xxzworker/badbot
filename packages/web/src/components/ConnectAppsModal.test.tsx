// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpPreset, McpServerView } from "@pibot/protocol";

const mocks = vi.hoisted(() => ({ load: vi.fn(), presets: vi.fn(), add: vi.fn() }));
vi.mock("../api/index.js", () => ({ api: { getMcpServers: mocks.load, getMcpPresets: mocks.presets, createMcpServer: mocks.add } }));
import { ConnectAppsModal } from "./ConnectAppsModal.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const preset: McpPreset = { id: "browser", name: "浏览器", description: "读取网页", input: { name: "browser", command: "browser-tool", enabled: true }, setupHint: "请先安装浏览器。" };
function server(name = "browser", status: McpServerView["status"] = "ready"): McpServerView {
  return { name, status, command: "browser-tool", args: [], envKeys: [], url: null, enabled: true, trusted: false, tools: [] };
}
let container: HTMLDivElement;
let root: Root;
const close = vi.fn();
const manage = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  // jsdom does not implement native dialog methods; browser coverage tests real focus/Escape.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  mocks.load.mockResolvedValue({ servers: [] });
  mocks.presets.mockResolvedValue({ presets: [preset] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});
async function mount(): Promise<void> {
  await act(async () => root.render(<ConnectAppsModal onClose={close} onManage={manage} />));
}
function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
  if (!found) throw new Error(`Missing button: ${text}`);
  return found;
}
async function click(text: string): Promise<void> { await act(async () => button(text).click()); }
async function search(value: string): Promise<void> {
  const input = container.querySelector("input");
  if (!input) throw new Error("Missing search");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("connection picker", () => {
  it("loads actual presets, deduplicates added servers and searches names/descriptions", async () => {
    mocks.load.mockResolvedValue({ servers: [server(), server("custom", "error")] });
    mocks.presets.mockResolvedValue({ presets: [preset, { ...preset, id: "files", name: "文件", description: "读取目录", input: { name: "files", enabled: true } }] });
    await mount();
    expect(container.querySelector("[aria-label='已添加']")?.textContent).toContain("浏览器");
    expect(container.querySelector("[aria-label='可连接']")?.textContent).not.toContain("浏览器");
    expect(container.textContent).toContain("连接失败");
    await search("目录");
    expect(container.querySelectorAll(".connect-apps-row")).toHaveLength(1);
    expect(container.querySelector(".connect-apps-row")?.textContent).toContain("文件");
    await search("不存在");
    expect(container.textContent).toContain("没有找到匹配的应用");
  });

  it("shows setup only after selection, posts the exact preset, and does not call starting ready", async () => {
    mocks.add.mockResolvedValue(server("browser", "starting"));
    await mount();
    expect(container.textContent).not.toContain(preset.setupHint);
    await click("浏览器");
    expect(container.textContent).toContain(preset.setupHint);
    await click("添加连接");
    expect(mocks.add).toHaveBeenCalledExactlyOnceWith(preset.input);
    expect(container.textContent).toContain("连接中");
    expect(document.activeElement).toBe(button("配置连接器"));
    expect(container.querySelector("[aria-label='可连接']")).toBeNull();
    expect(container.textContent).not.toContain("连接成功");
    await click("配置连接器");
    expect(manage).toHaveBeenCalledOnce();
  });

  it("does not relabel a custom command as a same-named preset", async () => {
    mocks.load.mockResolvedValue({ servers: [{ ...server(), command: "unrelated-tool" }] });
    await mount();
    expect(container.querySelector(".connect-apps-name")?.textContent).toBe("browser");
    await click("browser");
    expect(container.textContent).not.toContain(preset.setupHint);
  });

  it("refreshes connection status while open and marks failed refreshes unknown", async () => {
    vi.useFakeTimers();
    mocks.load.mockResolvedValueOnce({ servers: [server("browser", "starting")] })
      .mockResolvedValueOnce({ servers: [server()] }).mockRejectedValue(new Error("offline"));
    await mount();
    expect(container.textContent).toContain("连接中");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(container.textContent).toContain("已连接");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(container.querySelector(".connect-apps-state")?.textContent).toBe("状态未知");
  });

  it("keeps failed creation retryable without inventing an added server", async () => {
    mocks.add.mockRejectedValueOnce(new Error("failed")).mockResolvedValue(server());
    await mount();
    await click("浏览器");
    await click("添加连接");
    expect(container.querySelector("[role='alert']")?.textContent).toContain("添加连接器失败");
    expect(container.querySelector("[aria-label='已添加']")).toBeNull();
    await click("添加连接");
    expect(container.querySelector("[role='alert']")).toBeNull();
    expect(container.textContent).toContain("已连接");
  });

  it("distinguishes load failure from an empty catalog and retries", async () => {
    mocks.load.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ servers: [] });
    mocks.presets.mockResolvedValue({ presets: [] });
    await mount();
    expect(container.textContent).toContain("暂时无法加载连接器");
    expect(container.textContent).not.toContain("还没有连接器");
    await click("重试");
    expect(container.textContent).toContain("还没有连接器");
    act(() => container.querySelector("dialog")?.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true })));
    expect(close).toHaveBeenCalledOnce();
  });
});
