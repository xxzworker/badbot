import { devices, expect, test, type Page } from "@playwright/test";

// iPhone Safari: a file with a long name must not make the chat scroll sideways. The name is cut with an
// ellipsis inside its card instead (WebKit, 390x844).
// launchOptions is reset: PLAYWRIGHT_CHROMIUM_EXECUTABLE in the shared config points at a Chromium binary.
test.use({ ...devices["iPhone 14"], browserName: "webkit", viewport: { width: 390, height: 844 }, launchOptions: {} });

const PASSWORD = "correct horse battery";
const LONG_NAME = "compression-worker-rollout-2026-11-14T08-00-00Z-registry.example.com-pibot.log";

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const widths = await page.evaluate(() => {
    const scroller = document.querySelector(".chat-messages-scroll") as HTMLElement;
    const root = document.scrollingElement as HTMLElement;
    return { chat: scroller.scrollWidth - scroller.clientWidth, page: root.scrollWidth - root.clientWidth };
  });
  expect(widths).toEqual({ chat: 0, page: 0 });
}

async function login(page: Page): Promise<void> {
  await page.goto(`${baseUrl()}/`, { waitUntil: "networkidle" });
  if (await page.getByRole("heading", { name: "首次初始化" }).isVisible().catch(() => false)) {
    await page.getByLabel("管理员昵称").fill("E2E 主人");
    await page.getByLabel(/登录密码/).fill(PASSWORD);
    await page.getByLabel("确认密码").fill(PASSWORD);
    await page.getByRole("button", { name: "完成初始化并进入" }).click();
    await page.getByRole("button", { name: "继续" }).click();
  } else if (await page.getByRole("button", { name: "登录" }).isVisible().catch(() => false)) {
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录" }).click();
  }
  await expect(page.getByRole("button", { name: "登录" })).toHaveCount(0);
}

for (const style of ["classic", "modern"] as const) {
  test(`${style}: an uploaded file with a long name stays inside its card on a phone`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("pibot.uiStyle", value), style);
    await login(page);
    await page.goto(`${baseUrl()}/chat/main`, { waitUntil: "networkidle" });
    await page.locator('input[type="file"]').setInputFiles({ name: LONG_NAME, mimeType: "text/plain", buffer: Buffer.from("ok\n") });
    await page.getByLabel("消息输入框").fill("部署完成，线上已经在跑新版本。");
    await page.getByLabel("消息输入框").press("Enter");
    const card = page.locator(".messages-stream .file-card").filter({ hasText: LONG_NAME }).last();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expectNoSidewaysScroll(page);
  });

  test(`${style}: a bot's file with a long name stays inside its card on a phone`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("pibot.uiStyle", value), style);
    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=file-cards`, { waitUntil: "networkidle" });
    await expect(page.locator(".assistant-message-container .file-card").filter({ hasText: LONG_NAME })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
}
