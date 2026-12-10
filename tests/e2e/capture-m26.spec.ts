import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

test.describe.configure({ mode: "serial" });

const PASSWORD = "correct horse battery";
const SCREENSHOT_DIR = join(import.meta.dirname, "test-results/screenshots/m26-web");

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
    (await page
      .getByRole("heading", { name: "首次初始化" })
      .isVisible()
      .catch(() => false))
  ) {
    await page.getByLabel("管理员昵称").fill("E2E 主人");
    await page.getByLabel(/登录密码/).fill(PASSWORD);
    await page.getByLabel("确认密码").fill(PASSWORD);
    await page.getByRole("button", { name: "完成初始化并进入" }).click();
    // The appearance step of the first-run flow; the offline model counts as configured, so it ends there.
    await page.getByRole("button", { name: "继续" }).click();
  } else if (
    await page.getByRole("button", { name: "登录" }).isVisible().catch(() => false)
  ) {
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
  await page.waitForTimeout(100);
}

test.describe("M2.6 Verification Screenshots", () => {
  test.beforeAll(() => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
  });

  test.beforeEach(() => {
    test.skip(
      process.env["CAPTURE_SCREENSHOTS"] !== "1",
      "Skipped unless CAPTURE_SCREENSHOTS=1",
    );
  });

  test("capture reminders list and dialog", async ({ page }) => {
    await login(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/settings/bots/main");

    const group = page.locator(".settings-wakeups");
    await expect(group.getByRole("heading", { name: "定时任务" })).toBeVisible();
    await group.getByRole("button", { name: "定时巡检", exact: true }).click();
    const dialog = page.locator("dialog.ui-modal[open]");
    await expect(dialog.getByRole("heading", { name: "新建定时任务" })).toBeVisible();

    // Dialog with the patrol preset filled in
    await setTheme(page, "light");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "wakeup-preset-dialog-1440-light.png") });
    await dialog.getByRole("button", { name: "创建", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(group.locator(".settings-wakeup-row")).toHaveCount(1, { timeout: 15_000 });
    await page.waitForTimeout(3400);

    // A second, repeating reminder
    await group.getByRole("button", { name: "新建定时任务", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: "新建定时任务" })).toBeVisible();
    await dialog.getByLabel("提示词").fill("每天检查发布进度");
    await dialog.getByRole("radio", { name: "多久后" }).click();
    await dialog.getByRole("textbox", { name: "多久后" }).fill("2h");
    await dialog.getByRole("combobox", { name: "重复" }).selectOption("daily");

    await setTheme(page, "light");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "wakeup-dialog-1440-light.png") });
    await setTheme(page, "dark");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "wakeup-dialog-1440-dark.png") });

    await dialog.getByRole("button", { name: "创建", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(group.locator(".settings-wakeup-row")).toHaveCount(2, { timeout: 15_000 });
    await page.waitForTimeout(3400);
    await group.scrollIntoViewIfNeeded();

    await setTheme(page, "light");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "wakeups-1440-light.png") });
    await setTheme(page, "dark");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "wakeups-1440-dark.png") });

    // Mobile 390
    await page.setViewportSize({ width: 390, height: 844 });
    await setTheme(page, "light");
    await open(page, "/settings/bots/main");
    await expect(page.locator(".settings-wakeup-row")).toHaveCount(2, { timeout: 15_000 });
    await page.locator(".settings-wakeups").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "wakeups-390-light.png") });
  });

  test("capture webhook token reveal", async ({ page }) => {
    await login(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/settings/bots/main");

    const group = page.locator(".settings-webhook");
    const toggle = group.getByRole("switch", { name: "启用外部事件" });
    await group.scrollIntoViewIfNeeded();
    await toggle.click();
    await expect(group.getByText("仅显示一次")).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(3400);
    await group.scrollIntoViewIfNeeded();

    await setTheme(page, "light");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "webhook-token-1440-light.png") });
    await setTheme(page, "dark");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "webhook-token-1440-dark.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await setTheme(page, "light");
    await open(page, "/settings/bots/main");
    await expect(page.locator(".settings-webhook").getByText("仅显示一次")).toHaveCount(0);
    await page.locator(".settings-webhook").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SCREENSHOT_DIR, "webhook-enabled-390-light.png") });
  });

  test("capture chat pill menu with reminders entry", async ({ page }) => {
    await login(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/chat/main");
    await page.locator(".chat-header-pill").click();
    const menu = page.locator(".chat-pill-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /定时任务/ })).toBeVisible();

    await setTheme(page, "light");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "chat-pill-menu-1440-light.png") });
    await setTheme(page, "dark");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "chat-pill-menu-1440-dark.png") });
  });

  test("capture memory tag groups", async ({ page }) => {
    await login(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, "/settings/memory");

    const section = page.locator(".memory-section");
    await expect(section.getByRole("heading", { name: "关于你" })).toBeVisible();
    const entries = [
      "[偏好] 回答尽量简短，先给结论。",
      "[人物] 搭档叫小林，负责后端。",
      "[项目] pibot 桌面端用 Tauri 打包。",
      "[约定] 周五下午不排会。",
      "周会固定在周五上午十点。",
    ];
    await section.getByRole("button", { name: "编辑", exact: true }).first().click();
    await section.locator("textarea").fill(entries.join("\n"));
    await section.getByRole("button", { name: "保存", exact: true }).click();
    await expect(section.locator(".memory-doc__group").first()).toBeVisible({ timeout: 15_000 });

    await page.waitForTimeout(3400);
    await setTheme(page, "light");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "memory-tags-1440-light.png") });
    await setTheme(page, "dark");
    await page.screenshot({ path: join(SCREENSHOT_DIR, "memory-tags-1440-dark.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await setTheme(page, "light");
    await open(page, "/settings/memory");
    await expect(page.locator(".memory-doc__group").first()).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: join(SCREENSHOT_DIR, "memory-tags-390-light.png") });
  });
});
