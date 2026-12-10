import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// Slow flows share one server and mutate bots/rooms, so keep them in order.
test.describe.configure({ mode: "serial" });

const PASSWORD = "correct horse battery";

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

function dataDir(): string {
  const value = process.env["PIBOT_E2E_DATA_DIR"];
  if (value === undefined) throw new Error("PIBOT_E2E_DATA_DIR was not set by global setup");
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

async function confirmDialog(page: Page, confirmLabel: string): Promise<void> {
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: confirmLabel, exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function apiPost(page: Page, path: string, body: unknown): Promise<number> {
  return page.evaluate(
    async ({ path, body }) => {
      const state = (await fetch("/api/v1/auth/state").then((response) => response.json())) as {
        csrfToken: string;
      };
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

/** Creates a bot through the API; an id that already exists is fine. */
async function ensureBot(page: Page, id: string, name: string): Promise<void> {
  expect([200, 201, 409]).toContain(await apiPost(page, "/bots", { id, name }));
}

/** All session transcripts of the test server, used to prove an answer reached the model. */
function sessionTranscript(): string {
  const sessions = join(dataDir(), "sessions");
  if (!existsSync(sessions)) return "";
  return readdirSync(sessions)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(sessions, name), "utf8"))
    .join("\n");
}

/** The bot's next turn after a card answer: the offline model echoes the hidden [CARD] message. */
function answeredWith(page: Page, option: string) {
  return page
    .locator(".messages-stream .message-row.is-assistant")
    .filter({ hasText: `用户回答了选项卡「你想选哪个方案？」：${option}` })
    .last();
}

async function noHorizontalOverflow(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
}

test("ask_user takes the second option, clears the card and passes the answer to the model", async ({ page }) => {
  await login(page);
  await send(page, "选一个");
  const card = page.locator(".ask-card").last();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card).toHaveAttribute("aria-label", "你想选哪个方案？");
  await card.getByRole("button", { name: "方案二" }).click();

  // The answer starts the bot's next turn as a hidden [CARD] message; the offline model echoes it,
  // so its reply carries the option that was clicked. The hidden message itself is never drawn.
  await expect(answeredWith(page, "方案二")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".messages-stream .message-row.is-user").filter({ hasText: "[CARD]" })).toHaveCount(0);
  await expect(page.locator(".ask-card")).toHaveCount(0, { timeout: 10_000 });
  // The clicked option is the tool result; that is what the model continues from.
  await expect.poll(() => sessionTranscript(), { timeout: 10_000 }).toContain("方案二");
});

test("approval allow runs the command and approval deny leaves the workspace alone", async ({ page }) => {
  await login(page);
  const dir = join(dataDir(), "workspace", "tmp-demo");
  const marker = join(dir, "keep.txt");

  mkdirSync(dir, { recursive: true });
  writeFileSync(marker, "allowed\n");
  await send(page, "删除");
  const allowCard = page.locator(".approval-card:not(.is-resolved)").last();
  await expect(allowCard).toBeVisible({ timeout: 15_000 });
  await expect(allowCard.locator(".approval-command")).toContainText("rm -rf ./tmp-demo");
  await allowCard.getByRole("button", { name: "允许执行该命令" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已允许" }).last()).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => existsSync(dir), { timeout: 10_000 }).toBe(false);

  mkdirSync(dir, { recursive: true });
  writeFileSync(marker, "denied\n");
  await send(page, "删除");
  const denyCard = page.locator(".approval-card:not(.is-resolved)").last();
  await expect(denyCard).toBeVisible({ timeout: 15_000 });
  await denyCard.getByRole("button", { name: "拒绝执行该命令" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已拒绝" }).last()).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(1000);
  expect(existsSync(marker)).toBe(true);
  expect(readFileSync(marker, "utf8")).toBe("denied\n");
});

test("stopping a running reply returns the composer and the next message still answers", async ({ page }) => {
  let stalled = false;
  await page.routeWebSocket(/.*\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof msg === "string" ? msg : msg.toString());
      } catch {
        server.send(msg);
        return;
      }
      const frame = parsed as { id?: string; req?: { type?: string } };
      const req = frame.req;
      if (req?.type === "chat.send" && !stalled) {
        stalled = true;
        ws.send(JSON.stringify({ kind: "res", id: frame.id, ok: true }));
        ws.send(
          JSON.stringify({
            kind: "ev",
            event: { type: "turn.state", botId: "main", state: "running" },
          }),
        );
        ws.send(
          JSON.stringify({
            kind: "ev",
            event: {
              type: "message.start",
              message: {
                id: "msg-qa-stop",
                botId: "main",
                role: "assistant",
                text: "QA 正在执行一个很长的回复…",
                createdAt: Date.now(),
              },
            },
          }),
        );
        return;
      }
      if (req?.type === "chat.abort") {
        ws.send(JSON.stringify({ kind: "res", id: frame.id, ok: true }));
        ws.send(
          JSON.stringify({
            kind: "ev",
            event: { type: "turn.state", botId: "main", state: "idle" },
          }),
        );
        return;
      }
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await login(page);
  await send(page, "QA 开始长回复");
  const stop = page.getByRole("button", { name: "停止回复" });
  await expect(stop).toBeVisible({ timeout: 5_000 });
  await stop.click();
  await expect(stop).toBeHidden({ timeout: 5_000 });
  await expect(page.locator(".turn-closing-row").filter({ hasText: "已停止" })).toBeVisible({ timeout: 5_000 });
  await expect(page.getByLabel("消息输入框")).toBeEnabled();

  const after = `停止后再发一条-${Date.now()}`;
  await send(page, after);
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${after}`)).toBeVisible({
    timeout: 15_000,
  });
});

test("offline reconnect keeps the transcript once and accepts a new message", async ({ page, context }) => {
  await login(page);
  const before = `断网前-${Date.now()}`;
  const echo = page.locator(".messages-stream").getByText(`（离线演示）你说：${before}`);
  await send(page, before);
  await expect(echo).toBeVisible({ timeout: 15_000 });

  await context.setOffline(true);
  // A resumed tab asks the socket to prove itself; offline, that check fails and reconnects only later.
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const banner = page.locator(".connection-banner");
  await expect(banner).toBeVisible({ timeout: 25_000 });
  await expect(banner).toContainText(/连接已断开|服务器连接已关闭/);
  await expect(echo).toHaveCount(1);
  await noHorizontalOverflow(page);

  await context.setOffline(false);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
  });
  await expect(banner).toBeHidden({ timeout: 25_000 });
  await expect(echo).toHaveCount(1, { timeout: 15_000 });

  const after = `断网后-${Date.now()}`;
  await send(page, after);
  const afterEcho = page.locator(".messages-stream").getByText(`（离线演示）你说：${after}`);
  await expect(afterEcho).toBeVisible({ timeout: 15_000 });
  await expect(echo).toHaveCount(1);
  await expect(afterEcho).toHaveCount(1);
});

test("creating a group in the UI with two selected assistants and mentioning one gets one answer", async ({ page }) => {
  await login(page);
  await ensureBot(page, "qa-group-a", "质检甲");
  await ensureBot(page, "qa-group-b", "质检乙");
  await page.reload({ waitUntil: "networkidle" });

  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建群聊" }).click();
  const dialog = page.locator("dialog.ui-modal[open]");
  await expect(dialog.getByRole("heading", { name: "新建群聊" })).toBeVisible();

  // The create dialog preselects existing assistants; start from nothing and pick exactly these two.
  const checked = dialog.locator('.room-member-tile[aria-checked="true"]');
  for (let remaining = await checked.count(); remaining > 0; remaining -= 1) {
    await checked.first().click();
  }
  await dialog.locator(".room-member-tile").filter({ hasText: "质检甲" }).click();
  await dialog.locator(".room-member-tile").filter({ hasText: "质检乙" }).click();
  await dialog.locator("summary.room-modal-more-summary").click();
  await dialog.getByLabel("群聊名称").fill("QA 质检群");
  await dialog.getByLabel("群管理员").selectOption("qa-group-a");
  await dialog.getByRole("button", { name: "创建群聊" }).click();

  await expect(page).toHaveURL(/\/rooms\/[^/]+$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "群聊会话区域" })).toBeVisible();
  await expect(page.getByRole("button", { name: "群聊 QA 质检群 详情与操作" })).toBeVisible();

  await send(page, "@质检甲 只回答这一条");
  const replies = page.locator(".message-row.is-assistant");
  await expect(replies.first()).toBeVisible({ timeout: 15_000 });
  await expect(replies).toHaveCount(1);
  await expect(replies.first()).toContainText("只回答这一条");
  await expect(replies.first().locator(".room-sender-name")).toHaveText("质检甲");
  // Give an accidental second member turn time to arrive before trusting the single reply.
  await page.waitForTimeout(1500);
  await expect(replies).toHaveCount(1);

  // A card the room's turn opens is answered in the room, not in the member's direct chat.
  await send(page, "@质检甲 选一个");
  const card = page.locator(".ask-card").last();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name: "方案二" }).click();
  await expect(page.locator(".ask-card")).toHaveCount(0, { timeout: 10_000 });
});

test("a new assistant can be created, renamed and deleted from the UI", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "新建", exact: true }).click();
  const newBotItem = page.getByRole("menuitem", { name: "新建助手" });
  if (await newBotItem.isVisible().catch(() => false)) await newBotItem.click();
  const dialog = page.locator("dialog.ui-modal[open]");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("助手名称").fill("QA 改名前");
  await dialog.getByRole("button", { name: "高级", exact: true }).click();
  await dialog.getByLabel("助手 ID").fill("qa-rename-bot");
  await dialog.getByRole("button", { name: "创建助手" }).click();
  await expect(page).toHaveURL(/\/chat\/qa-rename-bot$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();

  await open(page, "/settings/bots/qa-rename-bot");
  const nameField = page.getByLabel("助手名称");
  await expect(nameField).toHaveValue("QA 改名前", { timeout: 15_000 });
  await nameField.fill("QA 改名后");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".settings-save-bar")).toBeHidden({ timeout: 15_000 });
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByLabel("助手名称")).toHaveValue("QA 改名后", { timeout: 15_000 });

  await page.getByRole("button", { name: "更多设置" }).click();
  await page.getByRole("button", { name: "删除助手" }).click();
  await confirmDialog(page, "删除助手");
  await expect(page).toHaveURL(/\/settings\/bots$/, { timeout: 15_000 });
  await expect(page.locator(".bot-list-row").filter({ hasText: "QA 改名后" })).toHaveCount(0);
});

test("a scheduled task can be created, listed and deleted from the bot profile", async ({ page }) => {
  await login(page);
  await open(page, "/bots/main/schedule");
  // The page header says 定时任务; the section under it is the compact card with no title of its own.
  await expect(page.getByRole("heading", { name: "定时任务", level: 1 })).toBeVisible({ timeout: 15_000 });
  const group = page.locator(".settings-wakeups");

  const name = `QA 定时任务 ${Date.now()}`;
  await group.getByRole("button", { name: "新建定时任务", exact: true }).click();
  const dialog = page.locator("dialog.ui-modal[open]");
  await expect(dialog.getByRole("heading", { name: "新建定时任务" })).toBeVisible();
  await dialog.getByLabel("名称").fill(name);
  await dialog.getByLabel("提示词").fill("QA 到点跑一次");
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  const row = group.locator(".settings-wakeup-row").filter({ hasText: name });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.getByRole("button", { name: `删除定时任务 ${name}` }).click();
  await confirmDialog(page, "删除");
  await expect(row).toHaveCount(0, { timeout: 15_000 });
});

test("phone 390x844: ask_user options work and the answer continues the turn", async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "/chat/main");
  await send(page, "选一个");
  const card = page.locator(".ask-card").last();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name: "方案二" }).click();
  await expect(answeredWith(page, "方案二")).toBeVisible({ timeout: 15_000 });
  await noHorizontalOverflow(page);
});

test("phone 390x844: stop returns the composer and the next message still answers", async ({ page }) => {
  let stalled = false;
  await page.routeWebSocket(/.*\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof msg === "string" ? msg : msg.toString());
      } catch {
        server.send(msg);
        return;
      }
      const frame = parsed as { id?: string; req?: { type?: string } };
      const req = frame.req;
      if (req?.type === "chat.send" && !stalled) {
        stalled = true;
        ws.send(JSON.stringify({ kind: "res", id: frame.id, ok: true }));
        ws.send(
          JSON.stringify({
            kind: "ev",
            event: { type: "turn.state", botId: "main", state: "running" },
          }),
        );
        return;
      }
      if (req?.type === "chat.abort") {
        ws.send(JSON.stringify({ kind: "res", id: frame.id, ok: true }));
        ws.send(
          JSON.stringify({
            kind: "ev",
            event: { type: "turn.state", botId: "main", state: "idle" },
          }),
        );
        return;
      }
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "/chat/main");
  await send(page, "QA 手机长回复");
  const stop = page.getByRole("button", { name: "停止回复" });
  await expect(stop).toBeVisible({ timeout: 5_000 });
  await stop.click();
  await expect(stop).toBeHidden({ timeout: 5_000 });
  await expect(page.locator(".turn-closing-row").filter({ hasText: "已停止" })).toBeVisible({ timeout: 5_000 });
  await expect(page.getByLabel("消息输入框")).toBeEnabled();
  await noHorizontalOverflow(page);

  const after = `手机停止后再发-${Date.now()}`;
  await send(page, after);
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${after}`)).toBeVisible({
    timeout: 15_000,
  });
});

test("phone 390x844: a group can be created and one mentioned assistant answers", async ({ page }) => {
  await login(page);
  await ensureBot(page, "qa-mobile-a", "手机甲");
  await ensureBot(page, "qa-mobile-b", "手机乙");
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "/");

  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建群聊" }).click();
  const dialog = page.locator("dialog.ui-modal[open]");
  await expect(dialog.getByRole("heading", { name: "新建群聊" })).toBeVisible();
  const checked = dialog.locator('.room-member-tile[aria-checked="true"]');
  for (let remaining = await checked.count(); remaining > 0; remaining -= 1) {
    await checked.first().click();
  }
  await dialog.locator(".room-member-tile").filter({ hasText: "手机甲" }).click();
  await dialog.locator(".room-member-tile").filter({ hasText: "手机乙" }).click();
  await dialog.locator("summary.room-modal-more-summary").click();
  await dialog.getByLabel("群聊名称").fill("QA 手机群");
  await dialog.getByLabel("群管理员").selectOption("qa-mobile-a");
  await dialog.getByRole("button", { name: "创建群聊" }).click();

  await expect(page).toHaveURL(/\/rooms\/[^/]+$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "群聊会话区域" })).toBeVisible();
  const marker = `手机群消息-${Date.now()}`;
  await send(page, `@手机甲 ${marker}`);
  const replies = page.locator(".message-row.is-assistant").filter({ hasText: marker });
  await expect(replies.first()).toBeVisible({ timeout: 15_000 });
  await expect(replies).toHaveCount(1);
  await expect(replies.first().locator(".room-sender-name")).toHaveText("手机甲");
  await page.waitForTimeout(1500);
  await expect(replies).toHaveCount(1);
  await noHorizontalOverflow(page);
});
