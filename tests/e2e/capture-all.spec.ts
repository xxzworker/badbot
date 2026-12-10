import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

test.describe.configure({ mode: "serial", timeout: 300_000 });

const PASSWORD = "correct horse battery";
const SCREENSHOT_DIR = join(import.meta.dirname, "test-results/screenshots/m27");

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const;
const THEMES = ["light", "dark"] as const;

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

async function open(page: Page, path = "/"): Promise<void> {
  await page.goto(`${baseUrl()}${path}`, { waitUntil: "networkidle" });
}

async function login(page: Page): Promise<void> {
  await open(page);
  if (
    page.url().includes("/setup") ||
    (await page.getByRole("heading", { name: "首次初始化" }).isVisible().catch(() => false))
  ) {
    await page.getByLabel("管理员昵称").fill("E2E 主人");
    await page.getByLabel(/登录密码/).fill(PASSWORD);
    await page.getByLabel("确认密码").fill(PASSWORD);
    await page.getByRole("button", { name: "完成初始化并进入" }).click();
    // The appearance step of the first-run flow; the offline model counts as configured, so it ends there.
    await page.getByRole("button", { name: "继续" }).click();
  } else if (await page.getByRole("button", { name: "登录" }).isVisible().catch(() => false)) {
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录" }).click();
  }
  await expect(page).toHaveURL(/\/chat\/main$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate((t) => {
    document.documentElement.setAttribute("data-theme", t);
    document.documentElement.style.colorScheme = t;
  }, theme);
  await page.waitForTimeout(120);
}

interface CaptureOptions {
  /** Runs after each viewport change, e.g. to scroll a section into view. */
  prepare?: () => Promise<void>;
}

async function capture(page: Page, name: string, options: CaptureOptions = {}): Promise<void> {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(120);
    if (options.prepare !== undefined) await options.prepare();
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await page.screenshot({
        path: join(SCREENSHOT_DIR, `${name}-${viewport.width}-${theme}.png`),
      });
    }
  }
}

interface AuthStateLike {
  csrfToken?: string;
}

async function api<T>(
  page: Page,
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<T> {
  return page.evaluate(
    async ({ path: apiPath, method, body }): Promise<T> => {
      const stateRes = await fetch("/api/v1/auth/state", { credentials: "include" });
      const state = (await stateRes.json()) as AuthStateLike;
      const headers: Record<string, string> = {};
      if (typeof state.csrfToken === "string") headers["x-pibot-csrf"] = state.csrfToken;
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`/api/v1${apiPath}`, {
        method,
        credentials: "include",
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) {
        throw new Error(`API ${method} ${apiPath} failed with ${res.status}: ${await res.text()}`);
      }
      if (res.status === 204) return null as T;
      return (await res.json()) as T;
    },
    { path, method: options.method ?? "GET", body: options.body },
  );
}

async function openSettings(page: Page, path: string, title: string): Promise<void> {
  await open(page, path);
  await expect(page.locator(".ui-settings-header__title")).toHaveText(title, { timeout: 15_000 });
  await expect(page.locator(".settings-main")).toBeVisible();
  await page.waitForTimeout(300);
}

const scrollSettingsTop = async (page: Page): Promise<void> => {
  await page.locator(".settings-main").evaluate((element) => {
    element.scrollTop = 0;
  });
};

test.describe("M2.7 Screenshots", () => {
  test.beforeAll(() => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
  });

  test.beforeEach(() => {
    test.skip(process.env["CAPTURE_SCREENSHOTS"] !== "1", "Skipped unless CAPTURE_SCREENSHOTS=1");
  });

  test("setup, chat, search and group chat", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/");
    await expect(page.getByRole("heading", { name: "首次初始化" })).toBeVisible();
    await capture(page, "setup");

    await page.getByLabel("管理员昵称").fill("E2E 主人");
    await page.getByLabel(/登录密码/).fill(PASSWORD);
    await page.getByLabel("确认密码").fill(PASSWORD);
    await page.getByRole("button", { name: "完成初始化并进入" }).click();
    // The appearance step of the first-run flow; the offline model counts as configured, so it ends there.
    await page.getByRole("button", { name: "继续" }).click();
    await expect(page).toHaveURL(/\/chat\/main$/, { timeout: 15_000 });
    await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
    await capture(page, "chat-empty");

    const chatMain = page.getByRole("main", { name: "聊天会话区域" });
    await page.getByLabel("消息输入框").fill("帮我列个计划，记住我喜欢简短回答");
    await page.getByRole("button", { name: "发送消息" }).click();
    await expect(chatMain.getByText(/计划已经列好/).first()).toBeVisible({ timeout: 20_000 });
    await capture(page, "chat-conversation");

    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog", { name: "全局对话消息搜索" });
    await expect(palette).toBeVisible();
    await page.getByLabel("搜索消息内容").fill("计划");
    await expect(page.locator(".search-hit-item").first()).toBeVisible({ timeout: 15_000 });
    await capture(page, "search-palette");
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    await api(page, "/bots", {
      method: "POST",
      body: { id: "helper", name: "协作助手", avatar: "🦉" },
    });
    await api(page, "/rooms", {
      method: "POST",
      body: {
        id: "room-demo",
        name: "前端联调小分队",
        avatar: "🚀",
        memberIds: ["main", "helper"],
        adminId: "main",
        topic: "前端与后端一起联调，先对齐接口再动手。",
      },
    });

    await open(page, "/rooms/room-demo");
    const roomMain = page.getByRole("main", { name: "群聊会话区域" });
    await expect(roomMain).toBeVisible();
    await expect(page.getByRole("heading", { name: "前端联调小分队" })).toBeVisible();
    await page.getByLabel("消息输入框").fill("搜索一下前端联调的接口文档");
    await page.getByRole("button", { name: "发送消息" }).click();
    await expect(roomMain.getByText(/搜索好了/).first()).toBeVisible({ timeout: 20_000 });
    await capture(page, "group-chat");
  });

  test("chat states via dev scenarios", async ({ page }) => {
    await open(page, "/chat/bot-guanjia?scenario=streaming");
    await expect(page.locator(".activity-line")).toBeVisible();
    await capture(page, "chat-streaming");

    await open(page, "/chat/bot-guanjia?scenario=approval");
    await expect(page.locator(".approval-card")).toBeVisible();
    await capture(page, "chat-approval");

    await open(page, "/chat/bot-guanjia?scenario=tools-folded");
    await expect(page.locator(".assistant-bubble").first()).toBeVisible();
    await capture(page, "chat-media");

    await open(page, "/chat/bot-guanjia?scenario=row-states");
    await expect(page.locator(".bot-cross-row").first()).toBeVisible();
    await expect(page.locator(".turn-closing-row").first()).toBeVisible();
    await capture(page, "chat-rows");

    await open(page, "/?scenario=error");
    await expect(page.getByRole("heading", { name: "出了点问题" })).toBeVisible();
    await capture(page, "chat-error");
  });

  test("settings overview, bot detail and assistant dialogs", async ({ page }) => {
    await login(page);

    await openSettings(page, "/settings/general", "外观与对话");
    await capture(page, "settings-general", { prepare: () => scrollSettingsTop(page) });

    await openSettings(page, "/settings/bots", "助手");
    await capture(page, "settings-bots", { prepare: () => scrollSettingsTop(page) });

    await page.locator(".settings-content").getByRole("button", { name: "新建助手" }).first().click();
    const newBotDialog = page.locator("dialog.ui-modal[open]");
    await expect(newBotDialog.getByRole("heading", { name: "新建助手" })).toBeVisible();
    await capture(page, "dialog-new-bot");
    await page.keyboard.press("Escape");
    await expect(newBotDialog).toBeHidden();

    await openSettings(page, "/settings/bots/main", "管家");
    await capture(page, "settings-bot-detail", { prepare: () => scrollSettingsTop(page) });

    const wakeups = page.locator(".settings-wakeups");
    await wakeups.getByRole("button", { name: "新建定时任务", exact: true }).click();
    const wakeupDialog = page.locator("dialog.ui-modal[open]");
    await expect(wakeupDialog.getByRole("heading", { name: "新建定时任务" })).toBeVisible();
    await capture(page, "dialog-wakeup");
    await page.keyboard.press("Escape");
    await expect(wakeupDialog).toBeHidden();

    const webhook = page.locator(".settings-webhook");
    const webhookToggle = webhook.getByRole("switch", { name: "启用外部事件" });
    await webhookToggle.click();
    await expect(webhook.getByText("仅显示一次")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".ui-toasts .ui-toast")).toHaveCount(0, { timeout: 10_000 });
    await capture(page, "dialog-webhook-token", {
      prepare: async () => {
        await webhook.scrollIntoViewIfNeeded();
      },
    });

    await openSettings(page, "/settings/bots", "助手");
    await page.getByRole("button", { name: "添加电脑", exact: true }).first().click();
    const machineDialog = page.locator("dialog.ui-modal[open]");
    await expect(machineDialog.getByRole("heading", { name: "添加电脑" })).toBeVisible();
    await capture(page, "dialog-machine-add");
    await page.keyboard.press("Escape");
    await expect(machineDialog).toBeHidden();

    await openSettings(page, "/settings/models", "模型与密钥");
    await capture(page, "settings-models", { prepare: () => scrollSettingsTop(page) });
  });

  test("remaining settings pages and dialogs", async ({ page }) => {
    await login(page);

    await openSettings(page, "/settings/security", "权限与工具审批");
    await capture(page, "settings-security", { prepare: () => scrollSettingsTop(page) });

    await openSettings(page, "/settings/usage", "用量与账单");
    await capture(page, "settings-usage", { prepare: () => scrollSettingsTop(page) });

    await openSettings(page, "/settings/data", "更新与存储");
    await capture(page, "settings-data", { prepare: () => scrollSettingsTop(page) });

    for (const text of [
      "[偏好] 回答简短，先给结论。",
      "[人物] 搭档叫小林，负责后端接口。",
      "[项目] pibot 桌面端用 Tauri 打包。",
      "[项目] 发版前先跑一遍完整回归。",
      "[约定] 周五下午不排会。",
      "[其他] 常用截图放在 docs/screenshots。",
    ]) {
      await api(page, "/memories", { method: "POST", body: { scope: "user", text } });
    }
    await openSettings(page, "/settings/memory", "长期记忆");
    await capture(page, "settings-memory", { prepare: () => scrollSettingsTop(page) });

    const memorySection = page.locator(".memory-section");
    await memorySection.getByRole("button", { name: "编辑", exact: true }).first().click();
    await expect(memorySection.locator("textarea")).toBeVisible();
    await capture(page, "dialog-memory-edit", { prepare: () => scrollSettingsTop(page) });
    await memorySection.getByRole("button", { name: "取消", exact: true }).click();

    await openSettings(page, "/settings/channels", "消息渠道");
    await capture(page, "settings-channels", { prepare: () => scrollSettingsTop(page) });

    await openSettings(page, "/settings/mcp", "MCP 工具");
    await capture(page, "settings-mcp", { prepare: () => scrollSettingsTop(page) });
    await page.getByRole("button", { name: "添加服务器", exact: true }).first().click();
    const mcpDialog = page.locator("dialog.ui-modal[open]");
    await expect(mcpDialog.getByRole("heading", { name: "添加 MCP 服务器" })).toBeVisible();
    await capture(page, "dialog-mcp-add");
    await page.keyboard.press("Escape");
    await expect(mcpDialog).toBeHidden();

    await openSettings(page, "/settings/profile", "个人资料");
    await capture(page, "settings-profile", { prepare: () => scrollSettingsTop(page) });

    await openSettings(page, "/settings/account", "登录与安全");
    await capture(page, "settings-account", { prepare: () => scrollSettingsTop(page) });
  });

  test("login screen", async ({ page }) => {
    await open(page, "/login");
    await expect(page.getByRole("heading", { name: "登录 pibot" })).toBeVisible({ timeout: 15_000 });
    await capture(page, "login");
  });
});
