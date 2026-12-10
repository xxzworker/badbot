import { expect, test, type Page } from "@playwright/test";

// Chat column alignment: incoming bubble body, composer outer edge (附件 button), and floating header
// card share one left edge; outgoing bubble body, composer right edge (send/mic button), and floating
// header card share one right edge; bubble tails (11px) hang outside into the shared gutter unclipped.

const PASSWORD = "correct horse battery";
const TAIL_PX = 11;
const MIN_TAIL_CLEARANCE = 6;

const MODERN_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 926, height: 800 },
  { width: 925, height: 800 },
  { width: 768, height: 800 },
  { width: 390, height: 844 },
] as const;

const CLASSIC_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 768, height: 800 },
  { width: 390, height: 844 },
] as const;

const SCENARIO_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
] as const;

interface RectBox {
  left: number;
  right: number;
  width: number;
}

interface AlignMeasure {
  chatMain: RectBox | null;
  header: RectBox | null;
  assistantBubble: RectBox | null;
  userBubble: RectBox | null;
  composerContainer: RectBox | null;
  attachBtn: RectBox | null;
  actionBtn: RectBox | null;
  scrollerOverflow: number;
  docOverflow: number;
}

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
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

async function settleViewport(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(100);
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function sendTwoMessages(page: Page): Promise<void> {
  await page.goto(`${baseUrl()}/chat/main`, { waitUntil: "networkidle" });
  const input = page.getByLabel("消息输入框");
  await expect(input).toBeVisible({ timeout: 15_000 });

  for (const text of [
    "第一条对齐测试消息，检查气泡左边缘和附件按钮",
    "第二条对齐测试消息，检查发出气泡右边缘和输入栏",
  ]) {
    // The modern and classic tests share one bot, so an earlier run's echo may already be in the stream:
    // wait for one more copy than before, not for a single match.
    const echo = page.locator(".messages-stream").getByText(`（离线演示）你说：${text}`);
    const before = await echo.count();
    await input.fill(text);
    await input.press("Enter");
    await expect(echo).toHaveCount(before + 1, { timeout: 15_000 });
  }
}

async function measureChat(page: Page): Promise<AlignMeasure> {
  return page.evaluate(() => {
    const box = (selector: string, pickLast = false): RectBox | null => {
      const nodes = [...document.querySelectorAll(selector)];
      const el = pickLast ? nodes.at(-1) : nodes[0];
      if (el === undefined) return null;
      const r = el.getBoundingClientRect();
      return {
        left: Math.round(r.left * 100) / 100,
        right: Math.round(r.right * 100) / 100,
        width: Math.round(r.width * 100) / 100,
      };
    };
    const scroller = document.querySelector(".chat-messages-scroll");
    return {
      chatMain: box(".chat-main"),
      header: box(".chat-floating-header"),
      assistantBubble: box(".assistant-bubble", true),
      userBubble: box(".user-bubble", true),
      composerContainer: box(".composer-container"),
      attachBtn: box('button[aria-label="上传文件"]'),
      actionBtn: box(".composer-action-btn.is-circle"),
      scrollerOverflow: scroller === null ? 0 : scroller.scrollWidth - scroller.clientWidth,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

function expectWithinOnePx(actual: number, expected: number, label: string): void {
  expect(Math.abs(actual - expected), `${label}: ${String(actual)} vs ${String(expected)}`).toBeLessThanOrEqual(1);
}

test.describe("chat column alignment", () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
  });

  test("modern: incoming/outgoing bubbles, composer, attach button, and floating header share edges", async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "modern"));
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page);
    await sendTwoMessages(page);

    for (const vp of MODERN_VIEWPORTS) {
      await settleViewport(page, vp.width, vp.height);
      const m = await measureChat(page);
      const tag = `modern ${String(vp.width)}x${String(vp.height)}`;

      expect(m.chatMain, tag).not.toBeNull();
      expect(m.assistantBubble, tag).not.toBeNull();
      expect(m.userBubble, tag).not.toBeNull();
      expect(m.composerContainer, tag).not.toBeNull();
      expect(m.attachBtn, tag).not.toBeNull();
      expect(m.actionBtn, tag).not.toBeNull();

      const chatMain = m.chatMain!;
      const assistant = m.assistantBubble!;
      const user = m.userBubble!;
      const composer = m.composerContainer!;
      const attach = m.attachBtn!;
      const action = m.actionBtn!;

      expectWithinOnePx(assistant.left, composer.left, `${tag} assistant left == composer left`);
      expectWithinOnePx(assistant.left, attach.left, `${tag} assistant left == attach left`);
      expectWithinOnePx(user.right, composer.right, `${tag} user right == composer right`);
      expectWithinOnePx(user.right, action.right, `${tag} user right == action right`);

      if (vp.width >= 926) {
        expect(m.header, tag).not.toBeNull();
        const header = m.header!;
        expectWithinOnePx(header.left, assistant.left, `${tag} header left == assistant left`);
        expectWithinOnePx(header.right, user.right, `${tag} header right == user right`);
      }

      // Bubble tails hang 11px outside the bubble body into the gutter and must stay clear of the glass/pane edge.
      expect(assistant.left - TAIL_PX, `${tag} incoming tail clearance`).toBeGreaterThanOrEqual(
        chatMain.left + MIN_TAIL_CLEARANCE,
      );
      expect(user.right + TAIL_PX, `${tag} outgoing tail clearance`).toBeLessThanOrEqual(
        chatMain.right - MIN_TAIL_CLEARANCE,
      );
      expect(m.scrollerOverflow, `${tag} scroller overflow`).toBeLessThanOrEqual(0);
      expect(m.docOverflow, `${tag} document overflow`).toBeLessThanOrEqual(0);
    }
  });

  test("classic: incoming/outgoing bubbles and composer share edges", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "classic"));
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page);
    await sendTwoMessages(page);

    for (const vp of CLASSIC_VIEWPORTS) {
      await settleViewport(page, vp.width, vp.height);
      const m = await measureChat(page);
      const tag = `classic ${String(vp.width)}x${String(vp.height)}`;

      expect(m.assistantBubble, tag).not.toBeNull();
      expect(m.userBubble, tag).not.toBeNull();
      expect(m.composerContainer, tag).not.toBeNull();

      expectWithinOnePx(m.assistantBubble!.left, m.composerContainer!.left, `${tag} assistant left == composer left`);
      expectWithinOnePx(m.userBubble!.right, m.composerContainer!.right, `${tag} user right == composer right`);
      expect(m.scrollerOverflow, `${tag} scroller overflow`).toBeLessThanOrEqual(0);
      expect(m.docOverflow, `${tag} document overflow`).toBeLessThanOrEqual(0);
    }
  });

  test("modern: tool steps, date separators, approval/ask cards, and activity line follow the column", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("pibot.uiStyle", "modern");
      localStorage.setItem("pibot.displayMode", "debug");
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`, { waitUntil: "networkidle" });
    await expect(page.locator(".process-disclosure-wrapper").first()).toBeVisible();

    for (const vp of SCENARIO_VIEWPORTS) {
      await settleViewport(page, vp.width, vp.height);
      const tag = `tools-folded ${String(vp.width)}`;
      const boxes = await page.evaluate(() => {
        const box = (selector: string): RectBox | null => {
          const el = document.querySelector(selector);
          if (el === null) return null;
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left * 100) / 100, right: Math.round(r.right * 100) / 100, width: Math.round(r.width * 100) / 100 };
        };
        return {
          composer: box(".composer-container"),
          process: box(".process-disclosure-wrapper"),
          dateSep: box(".chat-date-separator"),
        };
      });
      expect(boxes.composer, tag).not.toBeNull();
      expect(boxes.process, tag).not.toBeNull();
      expect(boxes.dateSep, tag).not.toBeNull();
      expectWithinOnePx(boxes.process!.left, boxes.composer!.left, `${tag} process left == composer left`);
      expectWithinOnePx(boxes.dateSep!.left, boxes.composer!.left, `${tag} date separator left == composer left`);
      expectWithinOnePx(boxes.dateSep!.right, boxes.composer!.right, `${tag} date separator right == composer right`);
    }

    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=cards`, { waitUntil: "networkidle" });
    await expect(page.locator(".approval-card").first()).toBeVisible();
    await expect(page.locator(".ask-card").first()).toBeVisible();

    for (const vp of SCENARIO_VIEWPORTS) {
      await settleViewport(page, vp.width, vp.height);
      const tag = `cards ${String(vp.width)}`;
      const boxes = await page.evaluate(() => {
        const box = (selector: string): RectBox | null => {
          const el = document.querySelector(selector);
          if (el === null) return null;
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left * 100) / 100, right: Math.round(r.right * 100) / 100, width: Math.round(r.width * 100) / 100 };
        };
        return {
          composer: box(".composer-container"),
          approval: box(".approval-card"),
          ask: box(".ask-card"),
        };
      });
      expect(boxes.composer, tag).not.toBeNull();
      expect(boxes.approval, tag).not.toBeNull();
      expect(boxes.ask, tag).not.toBeNull();
      expectWithinOnePx(boxes.approval!.left, boxes.composer!.left, `${tag} approval left == composer left`);
      expectWithinOnePx(boxes.approval!.right, boxes.composer!.right, `${tag} approval right == composer right`);
      expectWithinOnePx(boxes.ask!.left, boxes.composer!.left, `${tag} ask left == composer left`);
    }

    // Activity line is shown in bot display mode.
    await page.addInitScript(() => localStorage.setItem("pibot.displayMode", "bot"));
    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=streaming`, { waitUntil: "networkidle" });
    await expect(page.locator(".activity-slot.is-busy .activity-line").first()).toBeVisible();

    for (const vp of SCENARIO_VIEWPORTS) {
      await settleViewport(page, vp.width, vp.height);
      const tag = `streaming ${String(vp.width)}`;
      const boxes = await page.evaluate(() => {
        const box = (selector: string): RectBox | null => {
          const el = document.querySelector(selector);
          if (el === null) return null;
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left * 100) / 100, right: Math.round(r.right * 100) / 100, width: Math.round(r.width * 100) / 100 };
        };
        return {
          composer: box(".composer-container"),
          activitySlot: box(".activity-slot.is-busy"),
          activityLine: box(".activity-slot.is-busy .activity-line"),
        };
      });
      expect(boxes.composer, tag).not.toBeNull();
      expect(boxes.activitySlot, tag).not.toBeNull();
      expect(boxes.activityLine, tag).not.toBeNull();
      expectWithinOnePx(boxes.activitySlot!.left, boxes.composer!.left, `${tag} activity slot left == composer left`);
      expectWithinOnePx(boxes.activityLine!.left, boxes.composer!.left, `${tag} activity line left == composer left`);
    }
  });
});
