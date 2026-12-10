// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_MODEL_SETTINGS, type ModelOption, type ProviderView } from "@pibot/protocol";
import { FeedbackProvider } from "../../ui/index.js";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getModels: vi.fn(),
    getSettings: vi.fn(),
    request: vi.fn(),
    testProvider: vi.fn(),
    updateProvider: vi.fn(),
  },
}));

vi.mock("../../api/index.js", () => ({ api: apiMock }));
vi.mock("../../auth/AuthContext.js", () => ({ useOptionalAuth: () => null }));

import { ModelsSettings } from "./ModelsSettings.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function provider(id: string, name: string, ready: boolean): ProviderView {
  return {
    id,
    kind: "chat",
    name,
    group: id === "custom" ? "own" : "international",
    apiKeySet: ready,
    ...(ready ? { apiKeyHint: "sk-…a1b2" } : {}),
    apiKeyFromEnv: false,
    ready,
  };
}

const models: ModelOption[] = Array.from({ length: 14 }, (_, index) => ({
  id: `openai/gpt-${index}`,
  name: `GPT ${index}`,
  provider: "openai",
  providerName: "OpenAI",
  supportsImages: index === 0,
  ...(index === 0 ? { reasoning: true, contextWindow: 1_047_576, cost: { input: 2, output: 8 } } : {}),
}));

const providers = [
  provider("openai", "OpenAI", true),
  ...Array.from({ length: 9 }, (_, index) => provider(`p${index}`, `Provider ${index}`, false)),
  provider("custom", "自定义 (OpenAI 兼容)", false),
];

let container: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => root.render(<FeedbackProvider><ModelsSettings /></FeedbackProvider>));
}

beforeEach(async () => {
  vi.clearAllMocks();
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  apiMock.getSettings.mockResolvedValue({ providers });
  apiMock.getModels.mockResolvedValue({ models });
  apiMock.request.mockResolvedValue({ ...DEFAULT_MODEL_SETTINGS, enabledModels: {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await mount();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("models settings", () => {
  it("shows what each model can do and filters a long model list", async () => {
    await act(async () => button("OpenAI的模型")?.click());
    const text = container.textContent ?? "";
    expect(text).toContain("思考");
    expect(text).toContain("识图");
    expect(text).toContain("1M 上下文");
    expect(text).toContain("$2 / $8 每百万 token");
    const search = container.querySelector<HTMLInputElement>('input[aria-label="搜索OpenAI的模型"]');
    expect(search).not.toBeNull();
    await act(async () => type(search as HTMLInputElement, "gpt 3"));
    expect(container.querySelectorAll(".provider-model-row")).toHaveLength(1);
    await act(async () => type(search as HTMLInputElement, "claude"));
    expect(container.querySelectorAll(".provider-model-row")).toHaveLength(0);
  });

  it("shows the masked key and a brand mark on the provider card, and initials when none exists", async () => {
    const card = container.querySelector(".provider-connected-item");
    expect(card?.textContent).toContain("已启用 14 / 14 · sk-…a1b2");
    expect(card?.querySelector(".provider-initial use")?.getAttribute("href")).toMatch(/#openai$/);
    await act(async () => button("添加服务商")?.click());
    const customInitial = [...document.querySelectorAll(".provider-compact-row")].find((node) => node.textContent?.includes("自定义"))?.querySelector(".provider-initial");
    expect(customInitial?.querySelector("svg")).toBeNull();
    expect(customInitial?.textContent).toBe("自");
  });

  it("offers model filters only on long lists, and 只看已启用 hides switched-off models", async () => {
    apiMock.request.mockResolvedValue({ ...DEFAULT_MODEL_SETTINGS, enabledModels: { openai: ["openai/gpt-1"] } });
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    await act(async () => button("OpenAI的模型")?.click());
    expect(container.querySelectorAll(".provider-model-row")).toHaveLength(14);
    await act(async () => button("只看已启用")?.click());
    expect([...container.querySelectorAll(".provider-model-row__name")].map((node) => node.textContent)).toEqual(["GPT 1"]);
  });

  it("has no model filters on a short list", async () => {
    apiMock.getModels.mockResolvedValue({ models: models.slice(0, 12) });
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    await act(async () => button("OpenAI的模型")?.click());
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(button("只看已启用")).toBeUndefined();
  });

  it("sets the default model from its row and shows it as the default", async () => {
    await act(async () => button("OpenAI的模型")?.click());
    apiMock.request.mockResolvedValue({ ...DEFAULT_MODEL_SETTINGS, enabledModels: {}, defaultModel: "openai/gpt-3" });
    await act(async () => button("把 GPT 3 设为默认")?.click());
    expect(apiMock.request).toHaveBeenLastCalledWith("/settings/models", {
      method: "PUT",
      body: JSON.stringify({ defaultModel: "openai/gpt-3" }),
    });
    expect(button("把 GPT 3 设为默认")).toBeUndefined();
    expect(container.textContent).toContain("GPT 3 · OpenAI");
  });

  it("opens a model's actions with a tap on its name, and closes them with another", async () => {
    await act(async () => button("OpenAI的模型")?.click());
    const row = () => [...container.querySelectorAll(".provider-model-row")].find((node) => node.textContent?.includes("GPT 4"));
    const name = row()?.querySelector<HTMLElement>(".provider-model-row__main");
    await act(async () => name?.click());
    expect(row()?.classList.contains("is-picked")).toBe(true);
    expect(container.querySelectorAll(".provider-model-row.is-picked")).toHaveLength(1);
    await act(async () => name?.click());
    expect(row()?.classList.contains("is-picked")).toBe(false);
  });

  it("switches all of a provider's models off and on in one save", async () => {
    await act(async () => button("OpenAI的模型")?.click());
    await act(async () => button("全部关闭")?.click());
    expect(apiMock.request).toHaveBeenLastCalledWith("/settings/models", {
      method: "PUT",
      body: JSON.stringify({ enabledModels: { openai: [] } }),
    });
  });

  it("tests one model by its bare id", async () => {
    apiMock.testProvider.mockResolvedValue({ ok: true, message: "连接成功", latencyMs: 120 });
    await act(async () => button("OpenAI的模型")?.click());
    await act(async () => button("测试 GPT 2")?.click());
    expect(apiMock.testProvider).toHaveBeenCalledWith("openai", { model: "gpt-2" });
    expect(container.textContent).toContain("连接成功 · 120ms");
  });

  it("searches the provider picker", async () => {
    await act(async () => button("添加服务商")?.click());
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索服务商"]');
    await act(async () => type(search as HTMLInputElement, "provider 3"));
    const names = [...document.querySelectorAll(".provider-compact-row strong")].map((node) => node.textContent);
    expect(names).toEqual(["Provider 3"]);
    await act(async () => type(search as HTMLInputElement, "nothing"));
    expect(document.body.textContent).toContain("没有找到");
  });

  it("fetches a custom endpoint's models and picks one with a click", async () => {
    apiMock.testProvider.mockResolvedValue({
      ok: true,
      message: "连接成功",
      modelDetails: [
        { id: "qwen-max", name: "qwen-max", reasoning: true, contextWindow: 131_072 },
        { id: "qwen-plus", name: "qwen-plus", reasoning: false },
      ],
    });
    await act(async () => button("添加服务商")?.click());
    const custom = [...document.querySelectorAll<HTMLButtonElement>(".provider-compact-row")].find((node) => node.textContent?.includes("自定义"));
    await act(async () => custom?.click());
    const baseUrl = document.querySelector<HTMLInputElement>('input[placeholder="https://…/v1"]');
    await act(async () => type(baseUrl as HTMLInputElement, "https://relay.example.com/v1/"));
    expect(document.body.textContent).toContain("请求地址：https://relay.example.com/v1/chat/completions");
    await act(async () => button("获取模型列表")?.click());
    expect(apiMock.testProvider).toHaveBeenCalledWith("custom", { baseUrl: "https://relay.example.com/v1/", model: "" });
    expect(document.body.textContent).toContain("获取到 2 个模型");
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((node) => node.textContent?.startsWith("qwen-max"));
    expect(option?.textContent).toContain("131k 上下文");
    await act(async () => option?.click());
    expect(option?.getAttribute("aria-selected")).toBe("true");
    // a picked id keeps the whole list, so another model is one click away
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(2);
  });
});
