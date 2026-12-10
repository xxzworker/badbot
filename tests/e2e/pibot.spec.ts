import { test, expect, type Page } from "@playwright/test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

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

/**
 * Playwright dismisses a native window.confirm on its own while no "dialog" listener is registered, so a
 * flow that pops one and then falls back to the app's dialog still passes. Registering this listener is
 * what turns that off: each native dialog is recorded (and dismissed here, or the page would hang), and
 * the test asserts the list is empty. Remove the listener or the toEqual([]) and the check is gone.
 */
function recordNativeDialogs(page: Page): string[] {
  const seen: string[] = [];
  page.on("dialog", (dialog) => {
    seen.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
  return seen;
}

/** Confirms an in-app useConfirm dialog. */
async function confirmDialog(page: Page, confirmLabel: string): Promise<void> {
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: confirmLabel, exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function login(page: Page): Promise<void> {
  await open(page);
  if (await page.getByRole("button", { name: "登录" }).isVisible().catch(() => false)) {
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录" }).click();
  }
  await expect(page).toHaveURL(/\/chat\/main$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
}

/** Picks 简洁/调试 in 设置 → 通用 (stored per browser), then returns to the chat. */
async function setDisplayMode(page: Page, label: "简洁" | "调试"): Promise<void> {
  await open(page, "/settings/general");
  await page.getByRole("radiogroup", { name: "对话显示" }).getByRole("radio", { name: label }).click();
  await open(page, "/chat/main");
}

test("setup lands on chat", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("heading", { name: "首次初始化" })).toBeVisible();
  await page.getByLabel("管理员昵称").fill("E2E 主人");
  await page.getByLabel(/登录密码/).fill(PASSWORD);
  await page.getByLabel("确认密码").fill(PASSWORD);
  await page.getByRole("button", { name: "完成初始化并进入" }).click();
  // Step 2 of the first-run flow (5cf02cd); the offline model counts as configured, so it is the last.
  await expect(page.getByRole("heading", { name: "选一个顺眼的外观" })).toBeVisible();
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page).toHaveURL(/\/chat\/main$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
  // A bot is for work, not only for questions: the composer names who you write to.
  await expect(page.getByLabel("消息输入框")).toHaveAttribute("placeholder", /^给 .+ 发消息$/);
});

test("sends a streamed fake reply and restores history after reload", async ({ page }) => {
  await login(page);
  const prompt = "你好，E2E 历史";
  await page.getByLabel("消息输入框").fill(prompt);
  await page.getByLabel("消息输入框").press("Enter");
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${prompt}`)).toBeVisible({ timeout: 15_000 });
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${prompt}`)).toBeVisible({ timeout: 15_000 });
});

test("generated image survives a page reload", async ({ page }) => {
  await login(page);
  await page.getByLabel("消息输入框").fill("画一只猫");
  await page.getByLabel("消息输入框").press("Enter");
  const image = page.locator('img[src*="/media/"]');
  await expect(image).toBeVisible({ timeout: 20_000 });
  expect(await image.count()).toBe(1);
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator('img[src*="/media/"]')).toHaveCount(1, { timeout: 15_000 });
});

test("logout revokes the old session and wrong password is shown", async ({ page, context }) => {
  const nativeDialogs = recordNativeDialogs(page);
  await login(page);
  const oldCookie = (await context.cookies(baseUrl())).find((cookie) => cookie.name === "pibot_session");
  expect(oldCookie).toBeDefined();
  await open(page, "/settings/account");
  await page.getByRole("button", { name: "退出登录" }).first().click();
  await confirmDialog(page, "退出登录");
  await expect(page).toHaveURL(/\/login$/);
  expect(nativeDialogs).toEqual([]);

  const oldSessionResponse = await fetch(`${baseUrl()}/api/v1/me`, {
    headers: { cookie: `pibot_session=${oldCookie?.value ?? ""}` },
  });
  expect(oldSessionResponse.status).toBe(401);

  await page.getByLabel("密码").fill("wrong password!!");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("alert")).toContainText("密码不正确");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page).toHaveURL(/\/chat\/main$/, { timeout: 15_000 });
});

test("classic logout, reached from the sidebar avatar, asks once, and 取消 keeps the session", async ({ page }) => {
  const nativeDialogs = recordNativeDialogs(page);
  await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "classic"));
  await login(page);
  const dialog = page.locator("dialog[open]");
  // The avatar opens 设置 itself; 退出登录 lives in 登录与安全.
  const chooseLogout = async (): Promise<void> => {
    await open(page, "/chat/main");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    // A wide screen opens 通用, whose first row is the theme the old avatar menu also offered.
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole("heading", { name: "外观与对话" })).toBeVisible();
    await page.getByRole("dialog", { name: "设置中心" }).getByRole("link", { name: "登录与安全" }).click();
    await page.getByRole("button", { name: "退出登录" }).click();
  };

  await chooseLogout();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(nativeDialogs).toEqual([]);
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();

  await chooseLogout();
  await confirmDialog(page, "退出登录");
  await expect(page).toHaveURL(/\/login$/);
  expect(nativeDialogs).toEqual([]);
});

test("settings pages and me render without console errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") {
      const text = message.text();
      if (text.includes("404 (Not Found)")) return;
      errors.push(`console: ${text}`);
    }
  });
  await login(page);
  for (const path of ["/settings/models", "/settings/bots", "/settings/security", "/settings/data", "/me"]) {
    await open(page, path);
    await expect(page.locator("body")).not.toContainText("请求失败");
  }
  expect(errors, errors.join("\n")).toEqual([]);
});

test("clearing the conversation empties the chat and archives the history", async ({ page }) => {
  await login(page);
  const prompt = "这条消息会被归档";
  await page.getByLabel("消息输入框").fill(prompt);
  await page.getByLabel("消息输入框").press("Enter");
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${prompt}`)).toBeVisible({ timeout: 15_000 });
  // Clearing a conversation lives in the bot's settings page, not in the chat menu.
  await open(page, "/settings/bots/main");
  await page.getByRole("button", { name: "更多设置" }).click();
  await page.getByRole("button", { name: "清空对话" }).click();
  await confirmDialog(page, "清空");
  await open(page, "/chat/main");
  await expect(page.getByText("分步执行计划")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(prompt, { exact: true })).toHaveCount(0);
  const dataDir = process.env["PIBOT_E2E_DATA_DIR"];
  if (dataDir === undefined) throw new Error("PIBOT_E2E_DATA_DIR was not set by global setup");
  await expect
    .poll(() => readdirSync(join(dataDir, "archive"), { withFileTypes: true }).length)
    .toBeGreaterThan(0);
});

test("an agent turn runs plan, memory and reminder tools and they persist", async ({ page }) => {
  await login(page);
  await setDisplayMode(page, "调试");
  await page.getByLabel("消息输入框").fill("帮我列个计划，记住我喜欢简短回答，明早提醒我看邮件");
  await page.getByLabel("消息输入框").press("Enter");
  await expect(page.locator(".messages-stream").getByText("（离线演示）好的，计划已经列好，已经记下了，定时任务已经设好。")).toBeVisible({
    timeout: 15_000,
  });
  // In debug mode every tool step is listed under the reply
  await expect(page.getByRole("region", { name: "工具调用步骤详情" }).first()).toBeVisible();
  await expect(page.getByText("记住：我喜欢简短回答").first()).toBeVisible();
  await expect(page.getByText(/定时任务 1h：/).first()).toBeVisible();
  // the pinned plan is the bot's working checklist: it folds away once the bot is idle
  await expect(page.getByText("列出要做的事")).toHaveCount(0);
  // persisted on the server
  const memories = await page.request.get(`${baseUrl()}/api/v1/memories`);
  expect(
    ((await memories.json()) as {
      memories: Array<{ text: string; scope: string; kind: string; authorBotId?: string | null }>;
    }).memories,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: "我喜欢简短回答", scope: "user", kind: "note", authorBotId: "main" }),
    ]),
  );
  const wakeups = await page.request.get(`${baseUrl()}/api/v1/bots/main/wakeups`);
  expect(((await wakeups.json()) as { wakeups: unknown[] }).wakeups.length).toBeGreaterThan(0);
  // search finds it (indexed from the session file after the turn)
  await expect
    .poll(async () => {
      const res = await page.request.get(`${baseUrl()}/api/v1/search?q=${encodeURIComponent("看邮件")}`);
      return ((await res.json()) as { hits: unknown[] }).hits.length;
    })
    .toBeGreaterThan(0);
  // a reload does not bring an idle bot's plan back
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByText("列出要做的事")).toHaveCount(0);
});

test("bot display hides tool steps and debug display shows them", async ({ page }) => {
  await login(page);
  const reply = page.locator(".messages-stream").getByText("（离线演示）好的，计划已经列好，已经记下了，定时任务已经设好。").last();
  const memoryStep = page.locator(".messages-stream").getByText("记住：我喜欢简短回答");
  await page.getByLabel("消息输入框").fill("帮我列个计划，记住我喜欢简短回答，明早提醒我看邮件");
  await page.getByLabel("消息输入框").press("Enter");
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(memoryStep).toHaveCount(0);
  await expect(page.locator(".activity-line")).toHaveCount(0);

  await setDisplayMode(page, "调试");
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(memoryStep.first()).toBeVisible();
  await setDisplayMode(page, "简洁");
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(memoryStep).toHaveCount(0);
});

test("API token authenticates bots and deletion revokes it", async ({ page }) => {
  await login(page);
  await open(page, "/settings/account");
  const label = `e2e token ${Date.now()}`;
  await page.getByPlaceholder("请输入新令牌用途描述，例如：GitHub Action 脚本").fill(label);
  await page.getByRole("button", { name: /生成新令牌/ }).click();
  const token = await page.getByText(/^pbt_[0-9a-f]+$/).textContent();
  expect(token).toMatch(/^pbt_[0-9a-f]+$/);
  const authorized = await fetch(`${baseUrl()}/api/v1/bots`, {
    headers: { authorization: `Bearer ${token ?? ""}` },
  });
  expect(authorized.status).toBe(200);

  const tokenRow = page.locator(".ui-settings-row").filter({ hasText: label });
  await tokenRow.getByRole("button", { name: "删除" }).click();
  await confirmDialog(page, "删除令牌");
  await expect(tokenRow).toHaveCount(0);
  const revoked = await fetch(`${baseUrl()}/api/v1/bots`, {
    headers: { authorization: `Bearer ${token ?? ""}` },
  });
  expect(revoked.status).toBe(401);
});

test("chat is usable on a 390 by 844 mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  if (await page.getByRole("button", { name: "登录" }).isVisible().catch(() => false)) {
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录" }).click();
  }
  // Phones open on the chat list, like Telegram; a tap opens the chat.
  await page.getByRole("button", { name: "选择 管家" }).click();
  await expect(page).toHaveURL(/\/chat\/main$/);
  // The send button replaces the microphone once there is text.
  await page.getByLabel("消息输入框").fill("手机上发一条");
  await expect(page.getByRole("button", { name: "发送消息" })).toBeVisible();
  const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(horizontalOverflow).toBe(false);
});

test("stop button stops a running turn (chat.abort) and returns to idle", async ({ page }) => {
  await page.routeWebSocket(/.*\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      try {
        const parsed = JSON.parse(typeof msg === "string" ? msg : msg.toString("utf8"));
        if (parsed.req?.type === "chat.send") {
          ws.send(JSON.stringify({ kind: "res", id: parsed.id, ok: true }));
          ws.send(
            JSON.stringify({
              kind: "ev",
              event: { type: "turn.state", botId: "main", state: "running" },
            })
          );
          ws.send(
            JSON.stringify({
              kind: "ev",
              event: {
                type: "message.start",
                message: {
                  id: "msg-abort-test",
                  botId: "main",
                  role: "assistant",
                  text: "正在执行长时间运算...",
                  createdAt: Date.now(),
                },
              },
            })
          );
          return;
        }
        if (parsed.req?.type === "chat.abort") {
          ws.send(JSON.stringify({ kind: "res", id: parsed.id, ok: true }));
          ws.send(
            JSON.stringify({
              kind: "ev",
              event: { type: "turn.state", botId: "main", state: "idle" },
            })
          );
          return;
        }
      } catch {}
      server.send(msg);
    });
    server.onMessage((msg) => {
      ws.send(msg);
    });
  });

  await login(page);
  await page.getByLabel("消息输入框").fill("测试打断任务");
  await page.getByRole("button", { name: "发送消息" }).click();

  const stopBtn = page.getByRole("button", { name: "停止回复" });
  await expect(stopBtn).toBeVisible({ timeout: 5_000 });
  // 简洁 display: an unfinished bubble stays hidden while the bot works, one activity line shows instead.
  await expect(page.locator(".activity-line")).toBeVisible();
  await expect(page.locator(".assistant-bubble").getByText("正在执行长时间运算...")).toBeHidden();

  await stopBtn.click();
  // Back to idle: the empty composer shows the microphone again, as Telegram does.
  await expect(stopBtn).toBeHidden({ timeout: 5_000 });
  await expect(page.locator(".assistant-bubble").getByText("正在执行长时间运算...")).toBeVisible();
});

test("message sent during a running turn shows queued and delivered states", async ({ page }) => {
  let userMsgId: string | null = null;
  await page.routeWebSocket(/.*\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      try {
        const parsed = JSON.parse(typeof msg === "string" ? msg : msg.toString("utf8"));
        if (parsed.req?.type === "chat.send") {
          if (userMsgId) {
            ws.send(JSON.stringify({ kind: "res", id: parsed.id, ok: true }));
            setTimeout(() => {
              ws.send(
                JSON.stringify({
                  kind: "ev",
                  event: {
                    type: "message.delivery",
                    botId: "main",
                    messageId: parsed.id,
                    clientId: parsed.req.clientId,
                    state: "delivered",
                  },
                })
              );
            }, 300);
            return;
          }
          userMsgId = parsed.id;
          ws.send(JSON.stringify({ kind: "res", id: parsed.id, ok: true }));
          ws.send(
            JSON.stringify({
              kind: "ev",
              event: { type: "turn.state", botId: "main", state: "running" },
            })
          );
          return;
        }
      } catch {}
      server.send(msg);
    });
    server.onMessage((msg) => {
      ws.send(msg);
    });
  });

  await login(page);
  await page.getByLabel("消息输入框").fill("第一条消息开启运行");
  await page.getByRole("button", { name: "发送消息" }).click();
  await expect(page.getByRole("button", { name: "停止回复" })).toBeVisible({ timeout: 5_000 });

  await page.getByLabel("消息输入框").fill("插话消息在忙碌中发送");
  await page.getByLabel("消息输入框").press("Enter");

  // One tick while it waits in the busy bot's inbox; once handed over, no receipt mark is left.
  const sent = page.locator(".message-row.is-user").last();
  await expect(sent.getByLabel("排队中")).toHaveText("✓", { timeout: 5_000 });
  await expect(sent.getByLabel("排队中")).toBeHidden({ timeout: 5_000 });
  await expect(sent.getByLabel("已送达")).toHaveCount(0);
});

test("dropped WebSocket reconnects and restores transcript", async ({ page }) => {
  let activeWs: { close: () => void } | null = null;
  let connections = 0;
  await page.routeWebSocket(/.*\/ws/, (ws) => {
    activeWs = ws;
    connections += 1;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await login(page);
  const prompt = "持久化历史测试";
  await page.getByLabel("消息输入框").fill(prompt);
  await page.getByRole("button", { name: "发送消息" }).click();
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${prompt}`)).toBeVisible({ timeout: 15_000 });

  expect(activeWs).not.toBeNull();
  const before = connections;
  activeWs!.close();

  // A quick reconnect stays silent (the banner only shows after a few seconds down).
  await expect.poll(() => connections, { timeout: 15_000 }).toBeGreaterThan(before);
  await expect(page.locator(".connection-banner")).toBeHidden();
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${prompt}`)).toBeVisible();
  const again = "重连后再发一条";
  await page.getByLabel("消息输入框").fill(again);
  await page.getByRole("button", { name: "发送消息" }).click();
  await expect(page.locator(".messages-stream").getByText(`（离线演示）你说：${again}`)).toBeVisible({ timeout: 15_000 });
});

test("streamed reply shows its first closed paragraph before the reply ends", async ({ page }) => {
  await page.routeWebSocket(/.*\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      try {
        const parsed = JSON.parse(typeof msg === "string" ? msg : msg.toString("utf8"));
        if (parsed.req?.type === "chat.send" && parsed.req.text.includes("多段流式")) {
          ws.send(JSON.stringify({ kind: "res", id: parsed.id, ok: true }));
          ws.send(
            JSON.stringify({
              kind: "ev",
              event: { type: "turn.state", botId: "main", state: "running" },
            })
          );
          ws.send(
            JSON.stringify({
              kind: "ev",
              event: {
                type: "message.start",
                message: {
                  id: "msg-stream-paragraphs",
                  botId: "main",
                  role: "assistant",
                  text: "",
                  createdAt: Date.now(),
                },
              },
            })
          );
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                kind: "ev",
                event: {
                  type: "message.delta",
                  botId: "main",
                  messageId: "msg-stream-paragraphs",
                  textDelta: "第一段已经完成的内容。\n\n",
                },
              })
            );
          }, 100);

          setTimeout(() => {
            ws.send(
              JSON.stringify({
                kind: "ev",
                event: {
                  type: "message.delta",
                  botId: "main",
                  messageId: "msg-stream-paragraphs",
                  textDelta: "第二段最后完成的内容。",
                },
              })
            );
            ws.send(
              JSON.stringify({
                kind: "ev",
                event: {
                  type: "message.end",
                  botId: "main",
                  messageId: "msg-stream-paragraphs",
                  message: {
                    id: "msg-stream-paragraphs",
                    botId: "main",
                    role: "assistant",
                    text: "第一段已经完成的内容。\n\n第二段最后完成的内容。",
                    createdAt: Date.now(),
                  },
                },
              })
            );
            ws.send(
              JSON.stringify({
                kind: "ev",
                event: { type: "turn.state", botId: "main", state: "idle" },
              })
            );
          }, 1000);
          return;
        }
      } catch {}
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await login(page);
  await page.getByLabel("消息输入框").fill("请给出多段流式回答");
  await page.getByRole("button", { name: "发送消息" }).click();

  // First paragraph should be visible BEFORE the full reply finishes (while second paragraph is delayed)
  const firstBubble = page.locator(".assistant-bubble").getByText("第一段已经完成的内容。");
  await expect(firstBubble).toBeVisible({ timeout: 5_000 });
  await expect(page.locator(".assistant-bubble").getByText("第二段最后完成的内容。")).toBeHidden();

  // Second paragraph arrives afterwards
  await expect(page.locator(".assistant-bubble").getByText("第二段最后完成的内容。")).toBeVisible({ timeout: 5_000 });
});

test("bot settings change model and it persists after reload", async ({ page }) => {
  await login(page);
  await open(page, "/settings/bots/main");
  const modelSelect = page.getByLabel("模型", { exact: true });
  await expect(modelSelect).toBeVisible();
  await expect(modelSelect).toHaveValue(/fake/);

  await modelSelect.selectOption({ label: "离线备用模型" });
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("助手设置已保存")).toBeVisible();

  // Reload page and verify model choice persisted
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.getByLabel("模型", { exact: true })).toHaveValue(/fallback|离线/);

  // Revert back to demo model
  await page.getByLabel("模型", { exact: true }).selectOption({ label: "离线演示模型" });
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("助手设置已保存")).toBeVisible();
});

test("composer does not send during IME composition", async ({ page }) => {
  await login(page);
  const input = page.getByLabel("消息输入框");
  await input.fill("nihao");

  // Dispatch compositionstart and a keydown Enter with keyCode 229 while composing
  await page.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement;
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 229,
        which: 229,
        bubbles: true,
        cancelable: true,
      })
    );
  });

  // Message should not be sent
  await expect(input).toHaveValue("nihao");
  await expect(page.locator(".user-bubble").filter({ hasText: "nihao" })).toHaveCount(0);

  // Dispatch compositionend
  await page.evaluate(() => {
    const el = document.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement;
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });

  // Normal enter after composition ends sends the message
  await page.waitForTimeout(50);
  await input.press("Enter");
  await expect(page.locator(".messages-stream").getByText("（离线演示）你说：nihao")).toBeVisible({ timeout: 15_000 });
});

test("settings modal nav switches sections and a destructive action asks for confirmation", async ({ page }) => {
  await login(page);
  // Open settings via direct URL
  await open(page, "/settings/general");
  const modal = page.locator('.settings-modal-panel[aria-label="设置中心"]');
  await expect(modal).toBeVisible();

  // Switch to "权限" section
  const navSecurity = modal.locator(".settings-nav-item").filter({ hasText: "权限" });
  await navSecurity.click();
  await expect(modal.getByRole("heading", { name: "权限与工具审批" })).toBeVisible();

  // Switch to "登录与安全" section
  const navAccount = modal.locator(".settings-nav-item").filter({ hasText: "登录与安全" });
  await navAccount.click();
  await expect(modal.getByRole("heading", { name: "登录与安全" })).toBeVisible();

  // Create a token to test destructive confirmation dialog
  const label = `test-del-${Date.now()}`;
  await modal.getByPlaceholder("请输入新令牌用途描述，例如：GitHub Action 脚本").fill(label);
  await modal.getByRole("button", { name: /生成新令牌/ }).click();

  const tokenRow = modal.locator(".ui-settings-row").filter({ hasText: label });
  await expect(tokenRow).toBeVisible();

  // Click delete button which triggers useConfirm
  await tokenRow.getByRole("button", { name: "删除" }).click();
  await confirmDialog(page, "删除令牌");
  await expect(tokenRow).toHaveCount(0);

  // Close modal via Escape
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
});

test("empty sidebar says what to do and offers the new-bot button", async ({ page }) => {
  await login(page);
  await open(page, "/chat/main?scenario=empty-sidebar");
  const sidebar = page.locator(".sidebar");
  await expect(sidebar.getByText("还没有对话，新建一个助手开始聊天")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "新建助手" })).toBeVisible();
  await expect(page.getByText("暂无可用助手")).toHaveCount(0);
});

test("新建助手 in the chat list creates a bot and lands in its chat", async ({ page }) => {
  await login(page);
  // The compose button opens the dialog directly, or asks 助手 or 群聊 once a group is possible.
  await page.getByRole("button", { name: "新建", exact: true }).click();
  const newBotItem = page.getByRole("menuitem", { name: "新建助手" });
  if (await newBotItem.isVisible()) await newBotItem.click();
  const dialog = page.locator("dialog.ui-modal[open]");
  // The create dialog opens over the chat, not over the settings modal.
  await expect(page.locator('.settings-modal-panel[aria-label="设置中心"]')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("助手名称").fill("E2E 助手");
  await dialog.getByRole("button", { name: "创建助手" }).click();
  await expect(page).toHaveURL(/\/chat\/[a-z0-9-]+$/, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible();
});

test("creates, pauses and deletes a reminder from bot settings", async ({ page }) => {
  await login(page);
  await open(page, "/settings/bots/main");
  const group = page.locator(".settings-wakeups");
  await expect(group.getByRole("heading", { name: "定时任务" })).toBeVisible();

  await group.getByRole("button", { name: "新建定时任务", exact: true }).click();
  const dialog = page.locator("dialog.ui-modal[open]");
  await expect(dialog.getByRole("heading", { name: "新建定时任务" })).toBeVisible();
  await dialog.getByLabel("提示词").fill("E2E 检查部署结果");
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  const row = group.locator(".settings-wakeup-row").filter({ hasText: "E2E 检查部署结果" });
  await expect(row).toBeVisible({ timeout: 15_000 });
  const toggle = row.getByRole("switch", { name: "E2E 检查部署结果 开关" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  await toggle.click();
  // Paused shows on the time line ("明天 08:00 · 已暂停"), next to the switch turning off.
  await expect(row.locator(".settings-wakeup-when")).toContainText("已暂停", { timeout: 15_000 });
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  await row.getByRole("button", { name: "删除定时任务 E2E 检查部署结果" }).click();
  await confirmDialog(page, "删除");
  await expect(row).toHaveCount(0, { timeout: 15_000 });
});

test("webhook token is shown once and the hook can be disabled", async ({ page }) => {
  await login(page);
  await open(page, "/settings/bots/main");
  await page.getByRole("button", { name: "更多设置" }).click();
  const group = page.locator(".settings-webhook");
  const toggle = group.getByRole("switch", { name: "启用外部事件" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  await toggle.click();
  await expect(group.getByText("仅显示一次")).toBeVisible({ timeout: 15_000 });
  const tokenCode = group.locator(".settings-webhook-token__row code");
  await expect(tokenCode).toHaveText(/^pbt_[0-9a-f]{48}$/);
  await expect(group.locator(".settings-webhook-curl pre")).toContainText("curl -X POST");
  await expect(group.locator(".settings-webhook-curl pre")).toContainText(
    "Authorization: Bearer pbt_",
  );
  await expect(group.locator(".settings-webhook-url")).toHaveText(/\/api\/v1\/hooks\/main$/);

  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("button", { name: "更多设置" }).click();
  await expect(group.locator(".settings-webhook-token")).toHaveCount(0);
  await expect(group.getByRole("switch", { name: "启用外部事件" })).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await group.getByRole("switch", { name: "启用外部事件" }).click();
  await confirmDialog(page, "停用");
  await expect(group.getByRole("switch", { name: "启用外部事件" })).toHaveAttribute(
    "aria-checked",
    "false",
  );
});
