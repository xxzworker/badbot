import { test, expect, type Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const PASSWORD = "correct horse battery";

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
  // Runs before pibot.spec.ts alphabetically, so it may meet a fresh server.
  if (await page.getByRole("heading", { name: "首次初始化" }).isVisible().catch(() => false)) {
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
  // These tests inspect tool rows, which only the 调试 display shows.
  await page.evaluate(() => localStorage.setItem("pibot.displayMode", "debug"));
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
}

test.describe("M2.3 features", () => {
  test.beforeEach(() => {
    test.skip(
      process.env["PIBOT_E2E_M23"] !== "1",
      "Skipped unless PIBOT_E2E_M23=1: the deliverable card is being reworked (rp-web-lean)",
    );
  });

  test("the fake model's 写文件 keyword shows one '写了 2 个文件' line", async ({ page }) => {
    await login(page);
    await page.getByLabel("消息输入框").fill("请帮我写文件");
    await page.getByLabel("消息输入框").press("Enter");

    // Deliverable folded line appears
    const deliverableLine = page.locator(".deliverable-disclosure-header");
    await expect(deliverableLine).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("写了 2 个文件")).toBeVisible();

    // Expand the line to check file details
    await deliverableLine.click();
    await expect(page.locator(".deliverable-item-card")).toHaveCount(2);
  });

  test("the machines section shows empty state, public key, and inline errors for empty form", async ({ page }) => {
    await login(page);
    await open(page, "/settings/bots");
    const modal = page.locator('.settings-modal-panel[aria-label="设置中心"]');
    await expect(modal).toBeVisible();

    // Public key card is visible
    await expect(modal.getByText("BadBot 的公钥")).toBeVisible();
    await expect(modal.locator(".machine-pubkey-code-box")).toBeVisible();

    // Empty state
    await expect(modal.getByText("暂无远程电脑")).toBeVisible();

    // Open Add Machine modal
    await modal.getByRole("button", { name: "添加电脑" }).first().click();
    const addModal = page.locator(".ui-modal__panel");
    await expect(addModal).toBeVisible();

    // Username defaults to root; clear it so submitting an empty form really is empty.
    await addModal.getByLabel("用户名").fill("");
    await addModal.getByRole("button", { name: "添加" }).click();

    // Check inline validation errors
    await expect(addModal.getByText("请输入电脑名称")).toBeVisible();
    await expect(addModal.getByText(/请输入.*地址/)).toBeVisible();
    await expect(addModal.getByText("请输入用户名")).toBeVisible();

    // Close modal
    await addModal.getByRole("button", { name: "取消" }).click();
    await expect(addModal).toBeHidden();
  });

  test("adding a machine that points at 127.0.0.1:1 shows '连接被拒绝…' after 测试连接", async ({ page }) => {
    await login(page);
    await open(page, "/settings/bots");
    const modal = page.locator('.settings-modal-panel[aria-label="设置中心"]');
    await expect(modal).toBeVisible();

    await modal.getByRole("button", { name: "添加电脑" }).first().click();
    const addModal = page.locator(".ui-modal__panel");
    await expect(addModal).toBeVisible();

    // Fill form (the ID is required; a Chinese name has no ASCII slug to derive one from)
    await addModal.getByLabel("名称").fill("失败测试机");
    await addModal.getByLabel("标识 ID").fill("refused-host");
    await addModal.getByLabel("地址").fill("127.0.0.1");
    await addModal.getByLabel("端口").fill("1");
    await addModal.getByLabel("用户名").fill("root");

    await addModal.getByRole("button", { name: "添加" }).click();
    await expect(addModal).toBeHidden();

    // Machine row should now exist
    const hostRow = modal.locator(".machine-item-card").filter({ hasText: "失败测试机" });
    await expect(hostRow).toBeVisible();

    // Click "测试连接"
    await hostRow.getByRole("button", { name: "测试连接" }).click();

    // The row's status badge reports the failure (the toast says the same thing).
    await expect(hostRow.getByText(/连接被拒绝/)).toBeVisible({ timeout: 10_000 });
  });

  test("the browser preset card adds a server", async ({ page }) => {
    await login(page);
    await open(page, "/settings/mcp");
    const modal = page.locator('.settings-modal-panel[aria-label="设置中心"]');
    await expect(modal).toBeVisible();

    // Presets group shows browser preset card
    const presetCard = modal.locator(".mcp-preset-card").filter({ hasText: "浏览器" });
    await expect(presetCard).toBeVisible();

    // Click "添加" button on preset card
    await presetCard.getByRole("button", { name: "添加" }).click();

    // Server should be added to the MCP list (its machine name is "browser")
    const serverCard = modal.locator(".mcp-server-card").filter({ hasText: "browser" });
    await expect(serverCard).toBeVisible({ timeout: 10_000 });
    await expect(serverCard.getByText(/就绪 · 启用 \d+ 个工具/)).toBeVisible();
  });
});
