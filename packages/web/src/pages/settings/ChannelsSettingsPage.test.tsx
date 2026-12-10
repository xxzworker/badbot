// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import type { BotConfigView, FeishuChannelView, TelegramChannelView } from "@pibot/protocol";
import { FeedbackProvider } from "../../ui/index.js";
import { ChannelsSettingsPage } from "./ChannelsSettingsPage.js";
import { api } from "../../api/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const defaultBot: BotConfigView = {
  id: "default-bot",
  name: "主力助手",
  avatar: "🤖",
  persona: "",
  model: "gpt-4",
  contextBudgetTokens: null,
  machine: null,
  busyMode: "queue",
  quietHours: null,
  capabilities: { web: false, image: false, shell: false, mcp: false, memory: false },
  createdAt: 0,
  updatedAt: 0,
};

const secondBot: BotConfigView = {
  ...defaultBot,
  id: "second-bot",
  name: "工作助手",
};

const unconfiguredTelegram: TelegramChannelView = {
  enabled: false,
  configured: false,
  botId: null,
  botUsername: null,
  owner: null,
  pairing: null,
  status: "off",
};

const unconfiguredFeishu: FeishuChannelView = {
  enabled: false,
  configured: false,
  botId: null,
  owner: null,
  pairing: null,
  status: "off",
  lastEventAt: null,
};

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

function findButton(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find(
    (btn) => btn.textContent?.trim() === text,
  );
}

async function renderPage(): Promise<void> {
  await act(async () => {
    root.render(
      <FeedbackProvider>
        <ChannelsSettingsPage />
      </FeedbackProvider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("ChannelsSettingsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setVisibility("visible");
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = true;
        },
      },
      close: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = false;
        },
      },
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(api, "getBots").mockResolvedValue({ bots: [defaultBot] } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    Reflect.deleteProperty(document, "visibilityState");
  });

  it("unconfigured channels show only a short line and 连接 button", async () => {
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path === "/channels/telegram") return unconfiguredTelegram as never;
      if (path === "/channels/feishu") return unconfiguredFeishu as never;
      return {} as never;
    });

    await renderPage();

    expect(container.textContent).toContain("消息渠道");
    expect(container.textContent).toContain("用 Telegram 私聊你的助手");
    expect(container.textContent).toContain("用飞书私聊你的助手");

    const connectButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "连接",
    );
    expect(connectButtons).toHaveLength(2);

    expect(container.querySelectorAll("input")).toHaveLength(0);
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(container.textContent).not.toContain("断开");
    expect(container.textContent).not.toContain("对话助手");
    expect(container.textContent).not.toContain("事件订阅地址");
    expect(container.textContent).not.toContain("测试连接");
    expect(container.textContent).not.toContain("待授权请求");
  });

  it("shows server connect error inline under the Telegram token input", async () => {
    vi.spyOn(api, "request").mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/channels/telegram" && !options?.method) return unconfiguredTelegram as never;
      if (path === "/channels/feishu" && !options?.method) return unconfiguredFeishu as never;
      if (path === "/channels/telegram" && options?.method === "PUT") {
        throw new Error("Bot Token 无效");
      }
      return {} as never;
    });

    await renderPage();

    const tgConnect = findButton("连接");
    expect(tgConnect).toBeDefined();
    await act(async () => {
      tgConnect?.click();
    });

    const tokenInput = container.querySelector<HTMLInputElement>('input[aria-label="Bot Token"]');
    expect(tokenInput).not.toBeNull();
    expect(container.querySelector('a[href="https://t.me/BotFather"]')).not.toBeNull();

    await act(async () => {
      if (tokenInput) setInputValue(tokenInput, "bad-token");
    });

    const form = container.querySelector("form.channels-connect-form");
    expect(form).not.toBeNull();
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    const alert = container.querySelector('form.channels-connect-form [role="alert"]');
    expect(alert?.textContent).toContain("Bot Token 无效");
    expect(container.querySelector('input[aria-label="Bot Token"]')).not.toBeNull();
  });

  it("renders Feishu long-connection fields inside inline connect form", async () => {
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path === "/channels/telegram") return unconfiguredTelegram as never;
      if (path === "/channels/feishu") return unconfiguredFeishu as never;
      return {} as never;
    });

    await renderPage();

    const connectButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "连接",
    );
    await act(async () => {
      connectButtons[1]?.click();
    });

    expect(container.textContent).toContain("在飞书开放平台「事件与回调」选择「使用长连接接收事件」，并添加「接收消息」事件。");
    expect(container.querySelector('a[href="https://open.feishu.cn/app"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="App ID"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="App Secret"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="Verification Token"]')).toBeNull();
  });

  it("shows Telegram deep link with pairing code and allows canceling pairing", async () => {
    const pairingTelegram: TelegramChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      botUsername: "test_pibot",
      owner: null,
      pairing: { code: "K7M9P2", expiresAt: Date.now() + 185_000 },
      status: "connected",
    };

    const pairingFeishu: FeishuChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      owner: null,
      pairing: { code: "F4N8Q3", expiresAt: Date.now() + 125_000 },
      status: "connected",
      lastEventAt: null,
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/channels/telegram" && !options?.method) return pairingTelegram as never;
      if (path === "/channels/feishu" && !options?.method) return pairingFeishu as never;
      if (path === "/channels/telegram" && options?.method === "PUT") {
        return { ...pairingTelegram, pairing: null } as never;
      }
      return {} as never;
    });

    await renderPage();

    expect(container.textContent).toContain("已连接 @test_pibot");
    const openLink = Array.from(container.querySelectorAll("a")).find(
      (a) => a.textContent?.includes("在 Telegram 中打开"),
    );
    expect(openLink?.getAttribute("href")).toBe("https://t.me/test_pibot?start=K7M9P2");
    await vi.waitFor(() => expect(container.querySelector(".channels-pairing__qr svg")).not.toBeNull());
    expect(container.textContent).toContain("或发送");
    expect(container.textContent).toContain("/start K7M9P2");
    expect(container.textContent).toContain("剩余");

    expect(container.textContent).toContain("在飞书里私聊机器人发送");
    expect(container.querySelector("code.channels-pairing__code")?.textContent).toContain("/start K7M9P2");
    const codes = Array.from(container.querySelectorAll("code.channels-pairing__code")).map((el) => el.textContent);
    expect(codes).toContain("F4N8Q3");

    const cancelButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "取消",
    );
    await act(async () => {
      cancelButtons[0]?.click();
    });

    expect(api.request).toHaveBeenCalledWith(
      "/channels/telegram",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ pairing: "cancel" }),
      }),
    );
  });

  it("shows owner label and 更换 button to restart pairing", async () => {
    const ownedTelegram: TelegramChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      botUsername: "test_pibot",
      owner: { id: "12345", label: "Alice (@alice)" },
      pairing: null,
      status: "connected",
    };

    const ownedFeishu: FeishuChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      owner: { id: "oc_1", label: null },
      pairing: null,
      status: "connected",
      lastEventAt: null,
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/channels/telegram" && !options?.method) return ownedTelegram as never;
      if (path === "/channels/feishu" && !options?.method) return ownedFeishu as never;
      if (path === "/channels/telegram" && options?.method === "PUT") {
        return {
          ...ownedTelegram,
          pairing: { code: "NEW999", expiresAt: Date.now() + 600_000 },
        } as never;
      }
      return {} as never;
    });

    await renderPage();

    expect(container.textContent).toContain("Alice (@alice)");
    expect(container.textContent).toContain("已绑定");

    const replaceButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "更换",
    );
    expect(replaceButtons).toHaveLength(2);

    await act(async () => {
      replaceButtons[0]?.click();
    });

    expect(api.request).toHaveBeenCalledWith(
      "/channels/telegram",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ pairing: "start" }),
      }),
    );
    expect(container.textContent).toContain("/start NEW999");
  });

  it("shows channel errors below the header while the badge stays short", async () => {
    const errorTelegram: TelegramChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      botUsername: "test_pibot",
      owner: null,
      pairing: null,
      status: "error",
      error: "Telegram 连接失败：网络请求超时，请检查 Bot Token 和网络设置。",
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path === "/channels/telegram") return errorTelegram as never;
      if (path === "/channels/feishu") return unconfiguredFeishu as never;
      return {} as never;
    });

    await renderPage();

    expect(container.querySelector(".ui-badge")?.textContent).toBe("错误");
    const errorLine = container.querySelector(".channels-error");
    expect(errorLine?.textContent).toBe(errorTelegram.error);
    expect(errorLine?.tagName).toBe("P");
  });

  it("asks for confirmation on 断开 and sends { token: '' } only when confirmed", async () => {
    const configuredTelegram: TelegramChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      botUsername: "test_pibot",
      owner: { id: "12345", label: "Alice (@alice)" },
      pairing: null,
      status: "connected",
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/channels/telegram" && !options?.method) return configuredTelegram as never;
      if (path === "/channels/feishu" && !options?.method) return unconfiguredFeishu as never;
      if (path === "/channels/telegram" && options?.method === "PUT") {
        return { ...unconfiguredTelegram, owner: configuredTelegram.owner } as never;
      }
      return {} as never;
    });

    await renderPage();

    const menuButton = container.querySelector<HTMLButtonElement>('button[aria-label="Telegram 操作"]');
    expect(menuButton).toBeDefined();
    await act(async () => {
      menuButton?.click();
    });

    const disconnectBtn = findButton("断开");
    expect(disconnectBtn).toBeDefined();
    await act(async () => {
      disconnectBtn?.click();
    });

    const dialog = container.querySelector("dialog");
    expect(dialog?.open).toBe(true);
    expect(dialog?.textContent).toContain("断开 Telegram？");
    expect(dialog?.textContent).toContain("需要重新填写凭证才能再连上。");

    const putBeforeConfirm = vi
      .mocked(api.request)
      .mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(putBeforeConfirm).toHaveLength(0);

    const confirmBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (b) => b.textContent?.trim() === "断开",
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
    });

    expect(api.request).toHaveBeenCalledWith(
      "/channels/telegram",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ token: "" }),
      }),
    );
    expect(container.textContent).toContain("用 Telegram 私聊你的助手");
  });

  it("hides 对话助手 select with one bot and shows it with multiple bots", async () => {
    const configuredTelegram: TelegramChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      botUsername: "test_pibot",
      owner: null,
      pairing: null,
      status: "connected",
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/channels/telegram" && !options?.method) return configuredTelegram as never;
      if (path === "/channels/feishu" && !options?.method) return unconfiguredFeishu as never;
      if (path === "/channels/telegram" && options?.method === "PUT") {
        return { ...configuredTelegram, botId: "second-bot" } as never;
      }
      return {} as never;
    });

    // Single bot: hidden
    await renderPage();
    expect(container.textContent).not.toContain("对话助手");
    expect(container.querySelector('select[aria-label="Telegram 对话助手"]')).toBeNull();

    // Multiple bots: remount so initial load fetches the updated bot list
    act(() => root.unmount());
    root = createRoot(container);
    vi.spyOn(api, "getBots").mockResolvedValue({ bots: [defaultBot, secondBot] } as never);
    await renderPage();

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Telegram 对话助手"]');
    expect(select).not.toBeNull();
    expect(container.textContent).toContain("对话助手");

    await act(async () => {
      if (select) setSelectValue(select, "second-bot");
    });

    expect(api.request).toHaveBeenCalledWith(
      "/channels/telegram",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ botId: "second-bot" }),
      }),
    );
  });

  it("polls visible pairing channels every 2.5s and toasts 已绑定 when owner binds", async () => {
    vi.useFakeTimers();
    const baseNow = new Date("2026-12-09T12:00:00Z").getTime();
    vi.setSystemTime(baseNow);

    let tgView: TelegramChannelView = {
      enabled: true,
      configured: true,
      botId: "default-bot",
      botUsername: "test_pibot",
      owner: null,
      pairing: { code: "K7M9P2", expiresAt: baseNow + 600_000 },
      status: "connected",
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path === "/channels/telegram") return tgView as never;
      if (path === "/channels/feishu") return unconfiguredFeishu as never;
      return {} as never;
    });

    await renderPage();

    const initialCalls = vi.mocked(api.request).mock.calls.length;

    // Hidden tab must not poll
    setVisibility("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(vi.mocked(api.request).mock.calls.length).toBe(initialCalls);

    // Visible tab resumes and binds owner on next poll
    tgView = {
      ...tgView,
      pairing: null,
      owner: { id: "999", label: "Bob (@bob)" },
    };
    setVisibility("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Bob (@bob)");
    expect(container.textContent).toContain("已绑定");

    // Polling stops once pairing is null and status is connected
    const afterBindCalls = vi.mocked(api.request).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(vi.mocked(api.request).mock.calls.length).toBe(afterBindCalls);
  });
});
