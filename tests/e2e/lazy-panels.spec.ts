import { test, expect } from "@playwright/test";

// The chat details drawer and a bot's profile page load as their own chunks (kept out of the
// first-screen bundle, see scripts/budgets.mjs). Opening them in the built app must still work.

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "modern"));
});

test("the details drawer loads on first open and opens its sub-pages", async ({ page }) => {
  const chunks: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/assets/ChatDetailsPane")) chunks.push(request.url());
  });
  await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`);
  await expect(page.locator(".chat-main")).toBeVisible();
  expect(chunks, "not fetched before the drawer opens").toEqual([]);

  await page.getByRole("button", { name: /^管家 Bot 详情/ }).click();
  const pane = page.locator(".chat-details-pane");
  await expect(pane.locator(".chat-details-header-title")).toHaveText("助手信息");
  expect(chunks.length, "fetched on first open").toBeGreaterThan(0);

  await pane.getByRole("button", { name: "定时任务" }).click();
  await expect(pane.locator(".chat-details-header-title")).toHaveText("定时任务");
  await expect(pane.locator(".settings-wakeups")).toBeVisible();
});

test("a bot's profile page loads on its own route", async ({ page }) => {
  await page.goto(`${baseUrl()}/bots/bot-guanjia?scenario=tools-folded`);
  await expect(page.locator(".bot-profile-name")).toHaveText("管家 Bot");
  await page.goto(`${baseUrl()}/bots/bot-guanjia/schedule?scenario=tools-folded`);
  await expect(page.locator(".bot-profile-subtitle")).toHaveText("定时任务");
});

test("classic opens a bot's details in the same drawer, without leaving the chat", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "classic"));
  await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`);
  const pane = page.locator(".chat-details-pane");
  await page.getByRole("button", { name: /^管家 Bot 详情/ }).click();
  await page.getByRole("menuitem", { name: "查看资料" }).click();
  await expect(pane.locator(".chat-details-header-title")).toHaveText("助手信息");
  await expect(page).toHaveURL(/\/chat\/bot-guanjia\?/);
  await page.keyboard.press("Escape");
  await expect(pane).toHaveCount(0);

  // On a phone the pill opens it directly.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^管家 Bot 详情/ }).click();
  await expect(pane.locator(".chat-details-header-title")).toHaveText("助手信息");
  await expect(page).toHaveURL(/\/chat\/bot-guanjia\?/);
});

for (const style of ["modern", "classic"] as const) {
  test(`${style}: the details drawer floats over the chat and leaves its column as wide as it was`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("pibot.uiStyle", value), style);
    // Wide enough that a docked pane would have fit beside the message column.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`);
    const body = page.locator(".chat-workspace-body");
    await expect(body).toBeVisible();
    const before = await body.boundingBox();

    await page.getByRole("button", { name: /^管家 Bot 详情/ }).click();
    if (style === "classic") await page.getByRole("menuitem", { name: "查看资料" }).click();
    const pane = page.locator(".chat-details-pane");
    await expect(pane.locator(".chat-details-header-title")).toHaveText("助手信息");

    expect(await body.boundingBox()).toEqual(before);
    expect(await pane.evaluate((el) => getComputedStyle(el).position)).toBe("absolute");
    await expect(page.locator(".chat-details-backdrop")).toBeVisible();
  });
}
