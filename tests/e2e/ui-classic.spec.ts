import { expect, test, type Page } from "@playwright/test";

// Classic (经典工作台) details the owner sees on a phone and at the desk.
// Named to sort after pibot.spec.ts: files run in name order, and its first test needs the server's
// first-run setup, which this file's login would otherwise do first.

const PASSWORD = "correct horse battery";

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

async function login(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "classic"));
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

/**
 * Every control on screen whose hit area is under the bar, as "WxH label". The hit area is probed,
 * not computed: walk out from the control's centre until a point stops landing on it, so a clipped
 * collar or a neighbour that takes the overlap counts against it. List rows scroll under the floating
 * chat header and the composer dock, so those count as the screen's edge. Skipped: controls partly
 * scrolled out of their panel, the composer's textarea (any press in its capsule focuses it) and
 * links inside a description's running text (WCAG 2.5.8 inline exception).
 */
async function shortTargets(page: Page, bar: number): Promise<string[]> {
  await page.waitForTimeout(300);
  return page.evaluate((min) => {
    const selector =
      "button, a[href], [role=button], [role=menuitem], [role=tab], [role=radio], [role=switch], input:not([type=hidden]), select";
    const shown = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return false;
      for (let n: Element | null = el; n !== null; n = n.parentElement) {
        const c = getComputedStyle(n);
        if (c.display === "none" || c.visibility === "hidden" || c.opacity === "0") return false;
        if (n !== el && (c.overflowY !== "visible" || c.overflowX !== "visible")) {
          const p = n.getBoundingClientRect();
          if (r.top < p.top - 1 || r.bottom > p.bottom + 1) return false;
        }
      }
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && el.contains(hit);
    };
    const chrome = ".chat-floating-header, .chat-docked-shell";
    const reach = (el: Element): { w: number; h: number } => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const span = (dx: number, dy: number): number => {
        let n = 0;
        for (; n < 40; n += 1) {
          const x = cx + dx * (n + 1);
          const y = cy + dy * (n + 1);
          if (x < 0 || y < 0 || x > innerWidth - 1 || y > innerHeight - 1) return 99;
          const hit = document.elementFromPoint(x, y);
          if (hit !== null && !el.contains(hit) && hit.closest(chrome) !== null && el.closest(chrome) === null) return 99;
          if (hit === null || !el.contains(hit)) break;
        }
        return n;
      };
      return { w: Math.min(span(-1, 0), span(1, 0)) * 2 + 2, h: Math.min(span(0, -1), span(0, 1)) * 2 + 2 };
    };
    const short: string[] = [];
    for (const el of document.querySelectorAll(selector)) {
      if ((el as HTMLButtonElement).disabled || !shown(el)) continue;
      if (el.matches(".composer-textarea") || el.closest(".ui-settings-row__desc, .ui-settings-group__desc, p") !== null) continue;
      const { w, h } = reach(el);
      if (w < min || h < min) {
        const label = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? el.tagName;
        short.push(`${String(w)}x${String(h)} ${label.slice(0, 20)}`);
      }
    }
    return short;
  }, bar);
}

/** Sends a message with a code block, so the chat shows its 复制/下载 and the bubble's edit/copy. */
async function sendCodeMessage(page: Page): Promise<void> {
  await page.goto(`${baseUrl()}/chat/main`, { waitUntil: "networkidle" });
  await page.getByLabel("消息输入框").fill("看看这段\n\n```js\nconst port = 8015;\n```");
  await page.getByLabel("消息输入框").press("Enter");
  await expect(page.locator(".user-bubble .code-action-btn").first()).toBeVisible({ timeout: 15_000 });
}

/** Opens the bot's 记忆 in its details drawer, with one saved note so the page is not empty. */
async function openDrawerMemory(page: Page, mobile: boolean): Promise<void> {
  await page.goto(`${baseUrl()}/chat/main`, { waitUntil: "networkidle" });
  await page.locator(".chat-header-pill").click();
  if (!mobile) await page.getByRole("menuitem", { name: "查看资料" }).click();
  const drawer = page.locator(".chat-details-pane");
  await drawer.getByText("记忆", { exact: true }).click();
  if ((await drawer.locator(".memory-doc li").count()) === 0) {
    await drawer.getByRole("button", { name: "编辑", exact: true }).first().click();
    await drawer.locator("textarea").first().fill("## 偏好\n- 主人习惯结论先行。");
    await drawer.getByRole("button", { name: "保存", exact: true }).click();
    await expect(drawer.locator(".memory-doc li").first()).toBeVisible();
  }
}

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the chat list starts under its floating header", async ({ page }) => {
    await login(page);
    await page.goto(`${baseUrl()}/`, { waitUntil: "networkidle" });
    const header = page.locator(".sidebar > .rail-top");
    const firstRow = page.locator(".rail-bot-list .rail-bot-row").first();
    await expect(firstRow).toBeVisible();
    const headerBox = await header.boundingBox();
    const rowBox = await firstRow.boundingBox();
    if (headerBox === null || rowBox === null) throw new Error("header or first row has no box");
    // Scrolled to the top, the first chat must not slide under the brand, 搜索 and 新建.
    expect(rowBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
  });

  test("消息渠道's token field keeps its height", async ({ page }) => {
    await login(page);
    await page.goto(`${baseUrl()}/settings/channels`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "连接", exact: true }).first().click();
    const field = page.getByLabel("Bot Token");
    await field.scrollIntoViewIfNeeded();
    const box = await field.boundingBox();
    if (box === null) throw new Error("the token field has no box");
    // A phone settings field once collapsed to 20px and cut its placeholder off.
    expect(box.height).toBeGreaterThanOrEqual(36);
  });

  test("the avatar under the chat list opens the settings sections", async ({ page }) => {
    await login(page);
    await page.goto(`${baseUrl()}/`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    // The phone settings home: the owner's card on top, then every section, 登录与安全 included.
    const settings = page.getByRole("dialog", { name: "设置中心" });
    const profileCard = settings.locator('a.settings-nav-profile[href="/settings/profile"]');
    await expect(profileCard).toBeVisible();
    await expect(profileCard).toContainText(/\S/);
    await expect(settings.getByRole("link", { name: "登录与安全" })).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
  });
});

// The hit-area bar (classic-workbench.css, 12): 28x28 with a mouse, the design system's smallest
// control; 44x44 on a phone.
test("desk: everything that clicks is at least 28x28", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await sendCodeMessage(page);
  await page.locator(".user-bubble").last().hover();
  const found: Record<string, string[]> = { chat: await shortTargets(page, 28) };
  await openDrawerMemory(page, false);
  found["记忆"] = await shortTargets(page, 28);
  for (const path of ["/settings/general", "/settings/bots/main", "/settings/usage"]) {
    await page.goto(`${baseUrl()}${path}`, { waitUntil: "networkidle" });
    found[path] = await shortTargets(page, 28);
  }
  expect(found).toEqual({ chat: [], 记忆: [], "/settings/general": [], "/settings/bots/main": [], "/settings/usage": [] });
});

test.describe("phone hit areas", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("everything that clicks is at least 44x44", async ({ page }) => {
    await login(page);
    await page.goto(`${baseUrl()}/`, { waitUntil: "networkidle" });
    const found: Record<string, string[]> = { list: await shortTargets(page, 44) };
    await sendCodeMessage(page);
    found["chat"] = await shortTargets(page, 44);
    await openDrawerMemory(page, true);
    found["记忆"] = await shortTargets(page, 44);
    for (const path of ["/settings/general", "/settings/bots/main", "/settings/security"]) {
      await page.goto(`${baseUrl()}${path}`, { waitUntil: "networkidle" });
      found[path] = await shortTargets(page, 44);
    }
    expect(found).toEqual({ list: [], chat: [], 记忆: [], "/settings/general": [], "/settings/bots/main": [], "/settings/security": [] });
  });
});

// The bottom stack (classic-workbench.css, 13): the working line and the job card it describes read
// as one group, a tighter step than the card's to the composer, and the card's title continues the
// line's text column. They used to be 28px apart over a 12px (phone) or 8px (desk) step to the
// composer, with the title 9px left of the line's text.
for (const [name, viewport] of [["desk", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`${name}: the working line, its job card and the composer step evenly`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "classic"));
    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=streaming`, { waitUntil: "networkidle" });
    await expect(page.locator(".job-chip").first()).toBeVisible();
    // A long chat scrolled to its end puts the working line right above the dock.
    await page.addStyleTag({ content: ".messages-stream > :first-child { margin-top: 1200px !important; }" });
    await page.evaluate(() => {
      const list = document.querySelector(".chat-messages-scroll");
      if (list !== null) list.scrollTop = list.scrollHeight;
    });
    const box = async (selector: string) => {
      const found = await page.locator(selector).first().boundingBox();
      if (found === null) throw new Error(`${selector} has no box`);
      return found;
    };
    const line = await box(".messages-stream > .activity-slot.is-busy");
    const text = await box(".activity-line-text");
    const card = await box(".job-chip");
    const title = await box(".job-chip-title");
    const composer = await box(".composer-container");
    const lineToCard = card.y - (line.y + line.height);
    const cardToComposer = composer.y - (card.y + card.height);
    expect(lineToCard).toBeGreaterThanOrEqual(0);
    expect(lineToCard).toBeLessThan(cardToComposer);
    expect(Math.abs(title.x - text.x)).toBeLessThanOrEqual(1);
  });
}

// Classic's floating surfaces, pinned. The modern style reworks the same panels (outline, shadow,
// corners, menu motion) under :root:not([data-ui-style="classic"]), next to base rules and tokens
// both styles share, so a slip there would show up here first. Values taken from classic before
// that rework; change them only on purpose.
const CLASSIC_SURFACES: Record<"light" | "dark", Record<string, Record<string, string>>> = {
  light: {
    ".sidebar": {
      border: "0px none rgb(28, 28, 28) | 1px solid rgba(28, 28, 28, 0.08) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "0px",
      shadow: "none",
      background: "rgb(245, 245, 245)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".rail-modern-header, .rail-top": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".chat-floating-header": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".composer-container": {
      border: "1px solid rgba(28, 28, 28, 0.24) | 1px solid rgba(28, 28, 28, 0.24) | 1px solid rgba(28, 28, 28, 0.24) | 1px solid rgba(28, 28, 28, 0.24)",
      radius: "26px",
      shadow: "rgba(28, 28, 28, 0.08) 0px 4px 18px 0px, rgba(28, 28, 28, 0.06) 0px 1px 3px 0px",
      background: "rgb(255, 255, 255)",
      backdrop: "none",
      transition: "border-color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1), box-shadow 0.1s cubic-bezier(0.165, 0.84, 0.44, 1)",
      animation: "none",
      content: "normal",
    },
    ".composer-textarea": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".rail-bot-row": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "12px",
      shadow: "none",
      background: "rgba(28, 28, 28, 0.08)",
      backdrop: "none",
      transition: "width 0.24s cubic-bezier(0.2, 0.8, 0.2, 1), background-color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1)",
      animation: "none",
      content: "normal",
    },
    ".rail-bot-row::after": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "none",
    },
    ".search-palette-modal": {
      border: "1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08)",
      radius: "16px",
      shadow: "rgba(0, 0, 0, 0.22) 0px 16px 40px -8px",
      background: "rgb(255, 255, 255)",
      backdrop: "none",
      transition: "all",
      animation: "search-modal-in",
      content: "normal",
    },
    ".search-palette-bar": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 1px solid rgba(28, 28, 28, 0.08) | 0px none rgb(28, 28, 28)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".chat-pill-menu": {
      border: "1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08)",
      radius: "12px",
      shadow: "rgba(28, 28, 28, 0.08) 0px 4px 18px 0px, rgba(28, 28, 28, 0.06) 0px 1px 3px 0px",
      background: "rgb(255, 255, 255)",
      backdrop: "none",
      transition: "all",
      animation: "menu-appear",
      content: "normal",
    },
    ".chat-menu-item": {
      border: "0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28) | 0px none rgb(28, 28, 28)",
      radius: "6px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "background-color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1), color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1)",
      animation: "none",
      content: "normal",
    },
    ".chat-details-pane": {
      border: "1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08) | 1px solid rgba(28, 28, 28, 0.08)",
      radius: "16px",
      shadow: "rgba(28, 28, 28, 0.18) 0px 8px 30px 0px, rgba(28, 28, 28, 0.06) 0px 1px 4px 0px",
      background: "rgb(255, 255, 255)",
      backdrop: "none",
      transition: "transform 0.3s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
      animation: "none",
      content: "normal",
    },
  },
  dark: {
    ".sidebar": {
      border: "0px none rgb(237, 237, 237) | 1px solid rgba(255, 255, 255, 0.08) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "0px",
      shadow: "none",
      background: "rgb(18, 18, 18)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".rail-modern-header, .rail-top": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".chat-floating-header": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".composer-container": {
      border: "1px solid rgba(255, 255, 255, 0.16) | 1px solid rgba(255, 255, 255, 0.16) | 1px solid rgba(255, 255, 255, 0.16) | 1px solid rgba(255, 255, 255, 0.16)",
      radius: "26px",
      shadow: "rgba(0, 0, 0, 0.4) 0px 4px 18px 0px, rgba(0, 0, 0, 0.3) 0px 1px 3px 0px",
      background: "rgb(30, 30, 30)",
      backdrop: "none",
      transition: "border-color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1), box-shadow 0.1s cubic-bezier(0.165, 0.84, 0.44, 1)",
      animation: "none",
      content: "normal",
    },
    ".composer-textarea": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".rail-bot-row": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "12px",
      shadow: "none",
      background: "rgba(255, 255, 255, 0.1)",
      backdrop: "none",
      transition: "width 0.24s cubic-bezier(0.2, 0.8, 0.2, 1), background-color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1)",
      animation: "none",
      content: "normal",
    },
    ".rail-bot-row::after": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "none",
    },
    ".search-palette-modal": {
      border: "1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08)",
      radius: "16px",
      shadow: "rgba(0, 0, 0, 0.22) 0px 16px 40px -8px",
      background: "rgb(30, 30, 30)",
      backdrop: "none",
      transition: "all",
      animation: "search-modal-in",
      content: "normal",
    },
    ".search-palette-bar": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 1px solid rgba(255, 255, 255, 0.08) | 0px none rgb(237, 237, 237)",
      radius: "0px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "all",
      animation: "none",
      content: "normal",
    },
    ".chat-pill-menu": {
      border: "1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08)",
      radius: "12px",
      shadow: "rgba(0, 0, 0, 0.4) 0px 4px 18px 0px, rgba(0, 0, 0, 0.3) 0px 1px 3px 0px",
      background: "rgb(30, 30, 30)",
      backdrop: "none",
      transition: "all",
      animation: "menu-appear",
      content: "normal",
    },
    ".chat-menu-item": {
      border: "0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237) | 0px none rgb(237, 237, 237)",
      radius: "6px",
      shadow: "none",
      background: "rgba(0, 0, 0, 0)",
      backdrop: "none",
      transition: "background-color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1), color 0.1s cubic-bezier(0.165, 0.84, 0.44, 1)",
      animation: "none",
      content: "normal",
    },
    ".chat-details-pane": {
      border: "1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08) | 1px solid rgba(255, 255, 255, 0.08)",
      radius: "16px",
      shadow: "none",
      background: "rgb(30, 30, 30)",
      backdrop: "none",
      transition: "transform 0.3s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
      animation: "none",
      content: "normal",
    },
  },
};

for (const theme of ["light", "dark"] as const) {
  test(`desk, ${theme}: classic panels keep their outline, shadow, corners and motion`, async ({ page }) => {
    await page.addInitScript((value) => {
      localStorage.setItem("pibot.uiStyle", "classic");
      localStorage.setItem("pibot.theme", value);
    }, theme);
    const read = (selector: string, pseudo?: string) =>
      page.locator(selector).first().evaluate((el, after) => {
        const c = getComputedStyle(el, after);
        return {
          border: [c.borderTop, c.borderRight, c.borderBottom, c.borderLeft].join(" | "),
          radius: c.borderRadius,
          shadow: c.boxShadow,
          background: c.backgroundColor,
          backdrop: c.backdropFilter,
          transition: c.transition,
          animation: c.animationName,
          content: c.content,
        };
      }, pseudo);
    const seen: Record<string, Record<string, string>> = {};

    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`, { waitUntil: "networkidle" });
    await expect(page.locator(".chat-main")).toBeVisible();
    for (const selector of [".sidebar", ".rail-modern-header, .rail-top", ".chat-floating-header", ".composer-container", ".composer-textarea"]) {
      seen[selector] = await read(selector);
    }
    seen[".rail-bot-row"] = await read(".rail-bot-row");
    seen[".rail-bot-row::after"] = await read(".rail-bot-row", "::after");

    await page.keyboard.press("Control+K");
    await expect(page.getByRole("dialog", { name: "搜索助手、聊天与设置" })).toBeVisible();
    seen[".search-palette-modal"] = await read(".search-palette-modal");
    seen[".search-palette-bar"] = await read(".search-palette-bar");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: /^管家 Bot 详情/ }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    seen[".chat-pill-menu"] = await read(".chat-pill-menu");
    seen[".chat-menu-item"] = await read(".chat-menu-item");
    await page.getByRole("menuitem", { name: "查看资料" }).click();
    // Classic menus still unmount on the click itself; modern ones fold away first.
    await expect(page.locator(".chat-pill-menu")).toHaveCount(0, { timeout: 100 });
    await expect(page.locator(".chat-details-header-title")).toHaveText("助手信息");
    seen[".chat-details-pane"] = await read(".chat-details-pane");

    if (process.env["PIBOT_E2E_PRINT_SURFACES"] === "1") console.log(JSON.stringify({ [theme]: seen }, null, 2));
    expect(seen).toEqual(CLASSIC_SURFACES[theme]);
  });
}
