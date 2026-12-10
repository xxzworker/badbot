import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// Runs after pibot.spec.ts (files run in name order): that one checks first-run setup on the shared server.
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
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("消息输入框").fill(text);
  await page.getByLabel("消息输入框").press("Enter");
}

test("approval cards allow and reject a dangerous command", async ({ page }) => {
  await login(page);
  await send(page, "删除");
  const card = page.locator(".approval-card").last();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name: "允许执行该命令" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已允许" })).toBeVisible({ timeout: 10_000 });

  await send(page, "删除");
  const second = page.locator(".approval-card").last();
  await expect(second).toBeVisible({ timeout: 15_000 });
  await second.getByRole("button", { name: "拒绝执行该命令" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已拒绝" })).toBeVisible({ timeout: 10_000 });
});

test("ask_user options return the selected answer", async ({ page }) => {
  await login(page);
  await send(page, "选一个");
  const card = page.locator(".ask-card");
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name: "方案一" }).click();
  // The answer starts the bot's next turn as a hidden [CARD] message; the offline model echoes it,
  // so its reply carries the option that was clicked. The hidden message itself is never drawn.
  await expect(
    page.locator(".messages-stream .message-row.is-assistant").filter({ hasText: "用户回答了选项卡「你想选哪个方案？」：方案一" }).last(),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".messages-stream .message-row.is-user").filter({ hasText: "[CARD]" })).toHaveCount(0);
});

test("background work appears in the task bar and can be stopped", async ({ page }) => {
  await login(page);
  await send(page, "后台");
  const bar = page.locator('[aria-label="后台任务列表"]');
  await expect(bar).toBeVisible({ timeout: 10_000 });
  const job = bar.getByRole("button").first();
  await job.click();
  const stop = page.getByRole("button", { name: "停止任务" });
  if (await stop.isVisible().catch(() => false)) {
    await stop.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("contentinfo").getByRole("button", { name: "停止任务", exact: true }).click();
  }
  await expect(bar).toBeHidden({ timeout: 15_000 });
});

test("file delivery renders a downloadable card with hover styling", async ({ page }) => {
  await login(page);
  await send(page, "发文件");
  const link = page.getByRole("link", { name: "下载 note.md" });
  await expect(link).toBeVisible({ timeout: 15_000 });
  await link.hover();
  // The hover background fades in (background-color transition), so let the assertion retry.
  await expect(link).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(link).toHaveAttribute("download", "note.md");
});

test("document uploads appear on the sent bubble", async ({ page }) => {
  await login(page);
  await page.locator('input[type="file"]').setInputFiles({
    name: "upload.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# E2E 文件\n"),
  });
  const pending = page.getByRole("region", { name: "待发送附件" }).getByText("upload.md");
  await expect(pending).toBeVisible({ timeout: 10_000 });
  await send(page, "请看看这个文件");
  await expect(page.getByRole("link", { name: "下载 upload.md" })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".messages-stream").getByText("（离线演示）你说：请看看这个文件")).toBeVisible({ timeout: 15_000 });
  // The model itself must get the file: a copy in the workspace and the fenced text in the transcript.
  const dataDir = process.env["PIBOT_E2E_DATA_DIR"];
  if (dataDir === undefined) throw new Error("PIBOT_E2E_DATA_DIR was not set by global setup");
  expect(existsSync(join(dataDir, "workspace", "uploads", "upload.md"))).toBe(true);
  const sessions = join(dataDir, "sessions");
  const transcript = readdirSync(sessions)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(sessions, name), "utf8"))
    .join("\n");
  expect(transcript).toContain("# E2E 文件");
});

test("archives and executables reach the bot as plain files; unlisted types never leave the composer", async ({ page }) => {
  await login(page);
  const input = page.locator('input[type="file"]');
  const pending = page.getByRole("region", { name: "待发送附件" });
  await input.setInputFiles({ name: "disk.iso", mimeType: "application/x-iso9660-image", buffer: Buffer.from("CD001") });
  await expect(page.getByText("不支持这种文件")).toBeVisible();
  await input.setInputFiles([
    { name: "setup.exe", mimeType: "application/x-msdownload", buffer: Buffer.from("MZ") },
    { name: "project.zip", mimeType: "application/zip", buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
  ]);
  await expect(pending.getByText("setup.exe")).toBeVisible({ timeout: 10_000 });
  await expect(pending.getByText("project.zip")).toBeVisible();
  await expect(pending.getByText("disk.iso")).toHaveCount(0);
  await send(page, "请收下附件");
  await expect(page.getByRole("link", { name: "下载 setup.exe" })).toBeVisible({ timeout: 15_000 });
  const dataDir = process.env["PIBOT_E2E_DATA_DIR"];
  if (dataDir === undefined) throw new Error("PIBOT_E2E_DATA_DIR was not set by global setup");
  // Copied into the workspace for the bot to read, and nothing made them runnable on the way.
  for (const name of ["setup.exe", "project.zip"]) {
    const copy = join(dataDir, "workspace", "uploads", name);
    await expect.poll(() => existsSync(copy), { timeout: 15_000 }).toBe(true);
    expect(statSync(copy).mode & 0o111, name).toBe(0);
  }
});

test("search jumps to an earlier message and style survives reload", async ({ page }) => {
  await login(page);
  const unique = `跳转标记-${Date.now()}`; // no fake-model keyword (搜索 would call web_search)
  await send(page, unique);
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${unique}`)).toBeVisible({ timeout: 15_000 });

  // The index catches up ~300 ms after a turn; the dialog queries once, so wait for it first.
  await expect
    .poll(async () => {
      const response = await page.request.get(`${baseUrl()}/api/v1/search?${new URLSearchParams({ q: unique })}`);
      return ((await response.json()) as { hits: unknown[] }).hits.length;
    }, { timeout: 10_000 })
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "搜索对话" }).first().click();
  // One palette searches bots, chats, settings and messages.
  const search = page.getByRole("dialog", { name: "搜索助手、聊天与设置" });
  await search.getByRole("searchbox", { name: "搜索助手、聊天与设置" }).fill(unique);
  const hit = search.getByRole("option").filter({ hasText: unique }).first();
  await expect(hit).toBeVisible({ timeout: 10_000 });
  await hit.click();
  await expect(page.getByText(unique, { exact: true })).toBeVisible();

  await open(page, "/settings/general");
  await page.getByRole("radiogroup", { name: "界面风格" }).getByRole("radio", { name: "经典工作台" }).click();
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("data-ui-style", "classic");
  await page.getByRole("radiogroup", { name: "界面风格" }).getByRole("radio", { name: "现代通讯" }).click();
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("data-ui-style", "modern");
});

/** Bots and the room come from the API (the create dialogs have their own tests); the conversation runs in the UI. */
async function api(page: Page, path: string, body: unknown): Promise<number> {
  return page.evaluate(
    async ({ path, body }) => {
      const state = (await fetch("/api/v1/auth/state").then((response) => response.json())) as { csrfToken: string };
      const response = await fetch(`/api/v1${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pibot-csrf": state.csrfToken },
        body: JSON.stringify(body),
      });
      return response.status;
    },
    { path, body },
  );
}

test("room mentions and relay keep the group conversation moving", async ({ page }) => {
  await login(page);
  for (const bot of [
    { id: "researcher", name: "研究员" },
    { id: "ops", name: "运维" },
  ]) {
    expect([201, 409]).toContain(await api(page, "/bots", bot));
  }
  const roomStatus = await api(page, "/rooms", {
    id: "e2e-room",
    name: "E2E 协作群",
    memberIds: ["main", "researcher", "ops"],
    adminId: "main",
  });
  expect([200, 201, 409]).toContain(roomStatus);
  await open(page, "/rooms/e2e-room");
  const replies = page.locator(".message-row.is-assistant");

  // @ one member: only that member answers.
  await send(page, "@研究员 只回答这一条");
  await expect(replies).toHaveCount(1, { timeout: 15_000 });
  await expect(replies.last()).toContainText("只回答这一条");

  // @所有人: every member answers (the offline model echoes "@所有人", so more may follow).
  await send(page, "@所有人 各自说一句");
  await expect.poll(() => replies.count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(4);

  // In a two-member room the echoed "@管家 @研究员" keeps them handing over until the relay cap pauses the room;
  // the owner's next message resumes it.
  const relayStatus = await api(page, "/rooms", { id: "e2e-relay", name: "E2E 接力群", memberIds: ["main", "researcher"], adminId: "main" });
  expect([200, 201, 409]).toContain(relayStatus);
  await open(page, "/rooms/e2e-relay");
  const relayReplies = page.locator(".message-row.is-assistant");
  await send(page, "@管家 @研究员 开始接力");
  await expect(page.getByText("接力先停在这里，发条消息就能接着聊").first()).toBeVisible({ timeout: 30_000 });
  const paused = await relayReplies.count();
  await send(page, "好的");
  await expect.poll(() => relayReplies.count(), { timeout: 15_000 }).toBeGreaterThan(paused);
});

test("mobile navigation returns to the list and opens another chat", async ({ page }) => {
  await login(page);
  // A fresh tab at phone size, like a chat opened from a link or a notification. Resizing this desktop page and
  // reloading the same URL raced the app's own resize-time history rewrite: the reload could inherit {prev:"/"}
  // with no "/" entry under it, so back landed on /chat/main again.
  const phone = await page.context().newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await open(phone, "/chat/main");
  // The app slips the list under a directly opened chat once it has mounted; back is only meaningful after that.
  await phone.waitForFunction(() => (window.history.state as { prev?: unknown } | null)?.prev === "/");
  await phone.getByRole("button", { name: "返回列表" }).click();
  await expect(phone).not.toHaveURL(/\/chat\/main$/);
  await phone.getByRole("button", { name: "选择 研究员" }).click();
  await expect(phone).toHaveURL(/\/chat\/researcher$/);
  await phone.close();
});

test("the browser screen page says why there is nothing to show", async ({ page }) => {
  await login(page);
  await open(page, "/browser");
  await expect(page.getByRole("main", { name: "浏览器画面" })).toBeVisible();
  await expect(page.getByText("现在看不到浏览器画面")).toBeVisible();
  // No browser connector is set up on the e2e server, so the browser never started on a screen.
  await expect(page.getByText("浏览器还没有启动")).toBeVisible();
  await page.getByRole("button", { name: "返回" }).click();
  await expect(page).not.toHaveURL(/\/browser$/);
});
