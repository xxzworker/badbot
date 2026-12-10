/**
 * qa-ui-audit: screenshot + measurement harness for the UI walk-through.
 *
 * Audit-only. It changes no product code and asserts nothing about the product; it captures every
 * screen at three widths and two themes, and dumps what it saw (overflow, clipped text, sub-32px
 * targets on a phone, latin-on-screen) into `test-results/qa-ui-audit-shots/audit-data.json`
 * for the hand-written report.
 *
 * Skipped unless QA_UI_AUDIT=1, so `pnpm e2e` stays fast and green.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

test.describe.configure({ mode: "serial", timeout: 900_000 });

const PASSWORD = "correct horse battery";
const SHOT_DIR = join(import.meta.dirname, "../../test-results/qa-ui-audit-shots");
const DATA_FILE = join(SHOT_DIR, "audit-data.json");

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "narrow", width: 900, height: 700 },
  { name: "phone", width: 390, height: 844 },
] as const;
type Viewport = (typeof VIEWPORTS)[number];

const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];

interface RawMetrics {
  docOverflowX: number;
  overflowOut: string[];
  clipped: string[];
  smallTargets: string[];
  latin: string[];
}

interface ScreenRecord extends RawMetrics {
  screen: string;
  path: string;
  viewport: string;
  theme: Theme;
}

const records: ScreenRecord[] = [];
const notes: string[] = [];

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

async function open(page: Page, path = "/"): Promise<void> {
  await page.goto(`${baseUrl()}${path}`, { waitUntil: "networkidle" });
}

async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.evaluate((t) => {
    document.documentElement.setAttribute("data-theme", t);
    document.documentElement.style.colorScheme = t;
  }, theme);
  await page.waitForTimeout(150);
}

/** Everything the report needs to know about the current screen. Runs in the page. */
async function measure(page: Page): Promise<RawMetrics> {
  const raw: RawMetrics = await page.evaluate((): RawMetrics => {
    const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE", "KBD", "SAMP", "TEXTAREA"]);
    const LATIN = /[A-Za-z]/;
    const clip = (value: string, max: number): string =>
      value.length > max ? `${value.slice(0, max)}…` : value;

    const describe = (el: Element): string => {
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
      const tag = el.tagName.toLowerCase();
      return clip(`${tag}${cls === "" ? "" : `.${cls}`} ${text}`.trim(), 110);
    };

    const isVisible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const hiddenByAncestor = (el: Element): boolean => {
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        if (SKIP.has(node.tagName)) return true;
        if (node.hasAttribute("data-audit-skip")) return true;
        if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return true;
      }
      return false;
    };

    const insideScroller = (el: Element): boolean => {
      for (let node: Element | null = el.parentElement; node !== null && node !== document.body; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.overflowX !== "visible" || style.overflowY !== "visible") return true;
      }
      return false;
    };

    const all = Array.from(document.querySelectorAll("body *"));

    const overflowOut: string[] = [];
    for (const el of all) {
      if (hiddenByAncestor(el) || !isVisible(el) || insideScroller(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.right > window.innerWidth + 1 || rect.left < -1) {
        overflowOut.push(
          `${describe(el)} [${Math.round(rect.left)}..${Math.round(rect.right)} of ${window.innerWidth}]`
        );
      }
    }

    const clipped: string[] = [];
    for (const el of all) {
      if (hiddenByAncestor(el) || !isVisible(el)) continue;
      if (el.classList.contains("sr-only") || (el.closest(".sr-only") !== null)) continue;
      const style = getComputedStyle(el);
      const hidden = style.overflowX === "hidden" || style.textOverflow === "ellipsis";
      if (!hidden) continue;
      const delta = el.scrollWidth - el.clientWidth;
      if (delta > 2) clipped.push(`${describe(el)} [+${delta}px]`);
    }

    const smallTargets: string[] = [];
    if (window.innerWidth <= 430) {
      const candidates = all.filter(
        (el) =>
          el.matches("button, a, summary, select, input, [role=button], [role=switch], [role=menuitem]") &&
          !hiddenByAncestor(el) &&
          !el.classList.contains("sr-only") &&
          isVisible(el)
      );
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.height < 32 || rect.width < 32) {
          const label = el.getAttribute("aria-label") ?? el.getAttribute("title") ?? "";
          smallTargets.push(
            `${describe(el)}${label === "" ? "" : ` {${label}}`} ${Math.round(rect.width)}x${Math.round(rect.height)}`
          );
        }
      }
    }

    const latin = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
      if (text === "" || !LATIN.test(text)) continue;
      const parent = node.parentElement;
      if (parent === null || hiddenByAncestor(parent) || !isVisible(parent)) continue;
      latin.add(clip(text, 90));
    }
    for (const el of Array.from(document.querySelectorAll("[aria-label], [title], [placeholder], [alt]"))) {
      if (hiddenByAncestor(el) || !isVisible(el)) continue;
      for (const attr of ["aria-label", "title", "placeholder", "alt"]) {
        const value = el.getAttribute(attr);
        if (value === null || value.trim() === "" || !LATIN.test(value)) continue;
        latin.add(`<${el.tagName.toLowerCase()} ${attr}> ${clip(value, 70)}`);
      }
    }

    return {
      docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      overflowOut: overflowOut.slice(0, 12),
      clipped: clipped.slice(0, 20),
      smallTargets: Array.from(new Set(smallTargets)).slice(0, 40),
      latin: Array.from(latin).sort(),
    };
  });
  return raw;
}

interface ShootOptions {
  /** Runs after each viewport change, before the themes are applied. */
  prepare?: (viewport: Viewport) => Promise<void>;
  /** Extra shot of the bottom of an inner scroller (desktop only), e.g. ".settings-main". */
  bottomOf?: string;
  /** Capture only this width, for screens that exist at one width only. */
  only?: Viewport["name"];
}

async function shoot(page: Page, screen: string, options: ShootOptions = {}): Promise<void> {
  for (const viewport of VIEWPORTS) {
    if (options.only !== undefined && options.only !== viewport.name) continue;
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(200);
    if (options.prepare !== undefined) await options.prepare(viewport);
    for (const theme of THEMES) {
      await setTheme(page, theme);
      const path = new URL(page.url()).pathname;
      await page.screenshot({ path: join(SHOT_DIR, `${screen}-${viewport.width}x${viewport.height}-${theme}.png`) });
      records.push({ screen, path, viewport: viewport.name, theme, ...(await measure(page)) });
    }
    if (viewport.name === "desktop" && options.bottomOf !== undefined) {
      const scroller = page.locator(options.bottomOf).first();
      const scrollable = await scroller
        .evaluate((element) => element.scrollHeight - element.clientHeight > 8)
        .catch(() => false);
      if (scrollable) {
        await scroller.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await page.waitForTimeout(250);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await page.screenshot({
            path: join(SHOT_DIR, `${screen}-bottom-${viewport.width}x${viewport.height}-${theme}.png`),
          });
        }
        await scroller.evaluate((element) => {
          element.scrollTop = 0;
        });
      }
    }
  }
}

interface AuthStateLike {
  csrfToken?: string;
}

async function api<T>(
  page: Page,
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown } = {}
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
      if (!res.ok) throw new Error(`API ${method} ${apiPath} failed with ${res.status}: ${await res.text()}`);
      if (res.status === 204) return null as T;
      return (await res.json()) as T;
    },
    { path, method: options.method ?? "GET", body: options.body }
  );
}

/** Clicks when the locator exists, and reports whether the click happened. */
async function tryClick(locator: Locator, timeout = 6_000): Promise<boolean> {
  return locator
    .click({ timeout })
    .then(() => true)
    .catch(() => false);
}

/** Logs in, or completes first-run setup when the data dir is still empty. */
async function ensureSession(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, "/");
  if (page.url().includes("/setup")) {
    await expect(page.getByRole("heading", { name: "首次初始化" })).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("管理员昵称").fill("走查主人");
    await page.getByLabel(/登录密码/).fill(PASSWORD);
    await page.getByLabel("确认密码").fill(PASSWORD);
    await page.getByRole("button", { name: "完成初始化并进入" }).click();
    // The appearance step of the first-run flow; the offline model counts as configured, so it ends there.
    await page.getByRole("button", { name: "继续" }).click();
  } else if (await page.getByRole("button", { name: "登录" }).isVisible().catch(() => false)) {
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录" }).click();
  }
  await expect(page.getByRole("main", { name: "聊天会话区域" })).toBeVisible({ timeout: 20_000 });
  notes.push(`after login the address bar shows ${new URL(page.url()).pathname}`);
}

/** Chat scenarios are client-side fixtures, so they work on any fresh data dir. */
const SCENARIO = "?scenario=";
const SCENARIO_BOT = "/chat/bot-guanjia";

test.beforeAll(() => {
  mkdirSync(SHOT_DIR, { recursive: true });
});

test.beforeEach(({ page }) => {
  test.skip(process.env["QA_UI_AUDIT"] !== "1", "Skipped unless QA_UI_AUDIT=1");
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(25_000);
});

test.afterAll(() => {
  if (process.env["QA_UI_AUDIT"] !== "1") return;
  writeFileSync(DATA_FILE, `${JSON.stringify({ notes, records }, null, 2)}\n`, "utf8");
});

test("auth screens", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, "/");
  notes.push(`first load landed on ${new URL(page.url()).pathname}`);
  if (page.url().includes("/setup")) {
    await shoot(page, "setup");
    await expect(page.getByRole("heading", { name: "首次初始化" })).toBeVisible();
  } else {
    notes.push("data dir was already initialised; setup screen was not captured");
  }

  await ensureSession(page);
  notes.push(`chat shell heading: ${await page.locator("h1, h2").first().innerText().catch(() => "")}`);

  const loggedOut = await api(page, "/auth/logout", { method: "POST" })
    .then(() => true)
    .catch((error: unknown) => {
      notes.push(`logout failed: ${String(error)}`);
      return false;
    });
  if (loggedOut) {
    await open(page, "/login");
    const heading = page.getByRole("heading").first();
    notes.push(`login screen heading: ${await heading.innerText().catch(() => "(none)")}`);
    await shoot(page, "login");
  }
  await ensureSession(page);
});

test("chat screens", async ({ page }) => {
  await ensureSession(page);
  const chatMain = page.getByRole("main", { name: "聊天会话区域" });

  await shoot(page, "chat-empty");

  await page.getByLabel("消息输入框").fill("帮我列个计划，记住我喜欢简短回答");
  await page.getByRole("button", { name: "发送消息" }).click();
  await expect(chatMain.getByText(/计划已经列好/).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".activity-line")).toHaveCount(0, { timeout: 10_000 }).catch(() => undefined);
  await shoot(page, "chat-conversation");

  await page.keyboard.press("Control+K");
  const palette = page.getByRole("dialog", { name: "全局对话消息搜索" });
  if (await palette.isVisible().catch(() => false)) {
    await shoot(page, "search-palette");
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden({ timeout: 5_000 });
    notes.push("search palette closes on Escape");
  } else {
    notes.push("Ctrl+K did not open the search palette");
  }

  // The phone shell starts on the list, so it is checked on its own.
  await page.evaluate(() => {
    localStorage.removeItem("pibot.lastBot");
  });
  await open(page, "/");
  await page.waitForTimeout(800);
  await shoot(page, "chat-list", { only: "phone" });
  const searchButton = page.getByRole("button", { name: "搜索对话" }).first();
  if (await tryClick(searchButton, 4_000)) {
    await page.waitForTimeout(500);
    await shoot(page, "mobile-search", { only: "phone" });
    await page.keyboard.press("Escape");
  } else {
    notes.push("搜索对话 button not found on the phone list");
  }
  await ensureSession(page);

  // Composer emoji picker.
  const emojiButton = page.getByRole("button", { name: "表情" }).first();
  if (await tryClick(emojiButton, 4_000)) {
    await page.waitForTimeout(400);
    const picker = page.getByRole("menu", { name: "选择表情" });
    const pickerOpen = await picker.isVisible().catch(() => false);
    await shoot(page, "emoji-picker");
    if (pickerOpen) {
      await page.keyboard.press("Escape");
      notes.push(`emoji picker closes on Escape: ${await picker.isHidden({ timeout: 5_000 }).catch(() => false)}`);
    }
  } else {
    notes.push("表情 button not found in the composer");
  }

  // A long answer exists only if the fake model streams; grab the busiest chat state.
  await page.getByLabel("消息输入框").fill("运行 pwd 看看当前目录");
  await page.getByRole("button", { name: "发送消息" }).click();
  await expect(chatMain.getByText(/命令已经执行/).first()).toBeVisible({ timeout: 30_000 });
  await shoot(page, "chat-tools");
});

test("chat scenarios", async ({ page }) => {
  const scenarios = [
    "streaming",
    "approval",
    "tools-folded",
    "tools-expanded",
    "row-states",
    "300-messages",
    "reconnect",
    "bot-thread",
    "empty-sidebar",
    "empty",
    "silent-turn",
    "error",
  ];
  for (const scenario of scenarios) {
    await open(page, `${SCENARIO_BOT}${SCENARIO}${scenario}`);
    await page.waitForTimeout(1_200);
    const probes = await page.evaluate(() => {
      const names = [
        ".activity-line",
        ".approval-card",
        ".assistant-bubble",
        ".job-bar",
        ".bot-cross-row",
        ".turn-closing-row",
        ".connection-banner",
        ".bot-thread-row",
        ".chat-error",
      ];
      return names.filter((name) => document.querySelector(name) !== null);
    });
    notes.push(`scenario ${scenario}: present ${probes.join(", ") || "(none)"}`);
    await shoot(page, `scene-${scenario}`);
  }
});

test("rooms and bot profile screens", async ({ page }) => {
  await ensureSession(page);

  await api(page, "/bots", { method: "POST", body: { id: "helper", name: "协作助手", avatar: "🦉" } });
  for (const room of [
    {
      id: "room-demo",
      name: "前端联调小分队",
      avatar: "🚀",
      memberIds: ["main", "helper"],
      adminId: "main",
      topic: "前端与后端一起联调，先对齐接口再动手。",
    },
    {
      id: "room-long",
      name: "一个名字特别特别长的群聊用来检查标题会不会把整个头部挤坏掉的小分队",
      avatar: "🧪",
      memberIds: ["main", "helper"],
      adminId: "main",
      topic: "",
    },
  ]) {
    await api(page, "/rooms", { method: "POST", body: room }).catch((error: unknown) => {
      notes.push(`room ${room.id} create failed: ${String(error)}`);
    });
  }

  await open(page, "/rooms/room-demo");
  const roomMain = page.getByRole("main", { name: "群聊会话区域" });
  if (await roomMain.isVisible().catch(() => false)) {
    await shoot(page, "group-chat-empty");
    await page.getByLabel("消息输入框").fill("搜索一下前端联调的接口文档");
    await page.getByRole("button", { name: "发送消息" }).click();
    await expect(roomMain.getByText(/搜索好了/).first()).toBeVisible({ timeout: 30_000 });
    await shoot(page, "group-chat");
  } else {
    notes.push("group chat main region not visible");
  }

  await open(page, "/rooms/room-long");
  await shoot(page, "group-chat-long-title");

  for (const [screen, path] of [
    ["bot-profile", "/bots/main"],
    ["bot-library", "/bots/main/library"],
    ["bot-schedule", "/bots/main/schedule"],
    ["bot-memory", "/bots/main/memory"],
  ] as const) {
    if (screen === "bot-memory") continue; // 记忆 lives on the profile page itself
    await open(page, path);
    await page.waitForTimeout(600);
    await shoot(page, screen);
  }
});

test("settings screens", async ({ page }) => {
  await ensureSession(page);
  for (let index = 0; index < 6; index += 1) {
    await api(page, "/memories", {
      method: "POST",
      body: { scope: "user", text: `[项目] 走查用的第 ${index + 1} 条长期记忆，用来把列表撑长一点。` },
    }).catch(() => undefined);
  }

  const pages: { screen: string; path: string }[] = [
    { screen: "settings-home", path: "/settings" },
    { screen: "settings-general", path: "/settings/general" },
    { screen: "settings-bots", path: "/settings/bots" },
    { screen: "settings-bot-detail", path: "/settings/bots/main" },
    { screen: "settings-models", path: "/settings/models" },
    { screen: "settings-memory", path: "/settings/memory" },
    { screen: "settings-channels", path: "/settings/channels" },
    { screen: "settings-mcp", path: "/settings/mcp" },
    { screen: "settings-security", path: "/settings/security" },
    { screen: "settings-data", path: "/settings/data" },
    { screen: "settings-usage", path: "/settings/usage" },
    { screen: "settings-profile", path: "/settings/profile" },
    { screen: "settings-account", path: "/settings/account" },
  ];
  for (const entry of pages) {
    await open(page, entry.path);
    await page.waitForTimeout(700);
    await shoot(page, entry.screen, { bottomOf: ".settings-main" });
  }
});

test("phone pass with a touch pointer", async ({ browser }) => {
  // The default page has a mouse, so `(hover: none)` rules never apply. A real phone shows the always
  // visible row actions instead of hover-only ones, so the phone is also shot from a touch context.
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(25_000);
  try {
    await ensureSession(page);
    await shoot(page, "phone-touch-chat-empty", { only: "phone" });
    await page.getByLabel("消息输入框").fill("帮我列个计划");
    await page.getByRole("button", { name: "发送消息" }).click();
    await expect(
      page.getByRole("main", { name: "聊天会话区域" }).getByText(/计划已经列好/).first()
    ).toBeVisible({ timeout: 30_000 });
    await shoot(page, "phone-touch-chat-conversation", { only: "phone" });
    for (const [screen, path] of [
      ["phone-touch-settings-general", "/settings/general"],
      ["phone-touch-settings-memory", "/settings/memory"],
      ["phone-touch-settings-bots", "/settings/bots"],
      ["phone-touch-bot-profile", "/bots/main"],
    ] as const) {
      await open(page, path);
      await page.waitForTimeout(700);
      await shoot(page, screen, { only: "phone" });
    }
  } finally {
    await context.close();
  }
});

test("dialogs", async ({ page }) => {
  await ensureSession(page);

  await open(page, "/settings/bots");
  if (await tryClick(page.locator(".settings-content").getByRole("button", { name: "新建助手" }).first())) {
    const botDialog = page.locator("dialog.ui-modal[open]");
    if (await botDialog.isVisible().catch(() => false)) {
      await shoot(page, "dialog-new-bot");
      await page.keyboard.press("Escape");
      notes.push(`new bot dialog closes on Escape: ${await botDialog.isHidden({ timeout: 5_000 }).catch(() => false)}`);
    } else {
      notes.push("new bot dialog button exists but no dialog opened");
    }
  } else {
    notes.push("新建助手 button not found on /settings/bots");
  }

  await open(page, "/settings/bots/main");
  const wakeups = page.locator(".settings-wakeups");
  if (await tryClick(wakeups.getByRole("button", { name: "新建定时任务", exact: true }).first())) {
    const wakeupDialog = page.locator("dialog.ui-modal[open]");
    if (await wakeupDialog.isVisible().catch(() => false)) {
      await shoot(page, "dialog-wakeup");
      await page.keyboard.press("Escape");
      notes.push(`wakeup dialog closes on Escape: ${await wakeupDialog.isHidden({ timeout: 5_000 }).catch(() => false)}`);
    } else {
      notes.push("wakeup button exists but no dialog opened");
    }
  } else {
    notes.push("新建定时任务 button not found on /settings/bots/main");
  }

  await open(page, "/settings/mcp");
  for (const name of ["添加连接器", "添加服务器"]) {
    if (await tryClick(page.getByRole("button", { name, exact: true }).first(), 4_000)) {
      const mcpDialog = page.locator("dialog.ui-modal[open]");
      if (await mcpDialog.isVisible().catch(() => false)) {
        await shoot(page, "dialog-mcp-add");
        await page.keyboard.press("Escape");
        notes.push(`mcp dialog closes on Escape: ${await mcpDialog.isHidden({ timeout: 5_000 }).catch(() => false)}`);
      } else {
        notes.push(`「${name}」 opened no dialog`);
      }
      break;
    }
  }

  await open(page, "/settings/memory");
  const memorySection = page.locator(".memory-section");
  if (await tryClick(memorySection.getByRole("button", { name: "编辑", exact: true }).first(), 4_000)) {
    await page.waitForTimeout(300);
    await shoot(page, "dialog-memory-edit");
    await tryClick(memorySection.getByRole("button", { name: "取消", exact: true }), 3_000);
  } else {
    notes.push("编辑 button not found on /settings/memory");
  }

  // Message menu and lightbox live on the chat screen. The menu is positioned from the trigger's
  // rect once, so the viewport has to be final before the click (not resized afterwards).
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, "light");
  await open(page, "/chat/bot-guanjia?scenario=tools-folded");
  await page.waitForTimeout(600);
  const bubble = page.locator(".assistant-bubble").last();
  await bubble.hover({ timeout: 5_000 }).catch(() => undefined);
  const menuButton = page.getByRole("button", { name: "消息选项" }).last();
  if (await tryClick(menuButton, 4_000)) {
    const menu = page.getByRole("menu", { name: "消息操作" });
    const menuOpen = await menu.isVisible().catch(() => false);
    await shoot(page, "menu-message-actions", { only: "desktop" });
    if (menuOpen) {
      await page.keyboard.press("Escape");
      notes.push(`message menu closes on Escape: ${await menu.isHidden({ timeout: 5_000 }).catch(() => false)}`);
    }
  } else {
    notes.push("message options button not reachable");
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, "light");
  await open(page, "/chat/bot-guanjia?scenario=tools-folded");
  await page.waitForTimeout(600);
  const imageButton = page.getByRole("button", { name: "查看图片" }).first();
  const image = page.locator("main img[src^='data:image']").first();
  // The picture sits in a tool image card; clicking it enlarges it, Escape closes it again.
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, "light");
  const lightbox = page.getByRole("dialog", { name: "查看放大图片" });
  const openedByImage = await tryClick(image, 2_500) && (await lightbox.isVisible({ timeout: 5_000 }).catch(() => false));
  notes.push(`lightbox opens from the image itself: ${openedByImage}`);
  if (openedByImage) {
    await page.keyboard.press("Escape");
    notes.push(`lightbox closes on Escape: ${await lightbox.isHidden({ timeout: 5_000 }).catch(() => false)}`);
    await tryClick(image, 2_500);
    await lightbox.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  } else {
    notes.push(`查看图片 button as a fallback: ${await imageButton.dispatchEvent("click", undefined, { timeout: 4_000 }).then(() => true).catch(() => false)}`);
    await page.waitForTimeout(400);
  }
  await shoot(page, "dialog-lightbox");
  await page.keyboard.press("Escape");
});

test("keyboard walk-through", async ({ page }) => {
  await ensureSession(page);
  await open(page, "/chat/bot-guanjia?scenario=tools-folded");
  await page.waitForTimeout(600);
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.evaluate(() => {
    document.body.focus();
  });
  const order: string[] = [];
  const invisibleFocus: string[] = [];
  for (let index = 0; index < 30; index += 1) {
    await page.keyboard.press("Tab");
    const current = await page.evaluate(() => {
      const el = document.activeElement;
      if (el === null || el === document.body) return null;
      const style = getComputedStyle(el);
      const outline = `${style.outlineStyle} ${style.outlineWidth}`;
      const ring = style.boxShadow === "none" ? "" : "shadow";
      const label =
        el.getAttribute("aria-label") ??
        el.getAttribute("placeholder") ??
        (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
      return {
        text: `${el.tagName.toLowerCase()} ${label}`.trim(),
        visibleRing: !(outline.startsWith("none") && ring === ""),
        outline,
      };
    });
    if (current === null) {
      order.push("(body)");
      continue;
    }
    order.push(current.text);
    if (!current.visibleRing) invisibleFocus.push(`${current.text} (outline: ${current.outline})`);
  }
  notes.push(`tab order on chat: ${JSON.stringify(order)}`);
  notes.push(`focus without ring: ${JSON.stringify(invisibleFocus)}`);

  // Enter submits from the composer.
  const composer = page.getByLabel("消息输入框");
  await composer.fill("回车提交测试");
  await composer.press("Enter");
  const sent = await page
    .getByRole("main", { name: "聊天会话区域" })
    .getByText("回车提交测试")
    .first()
    .isVisible({ timeout: 10_000 })
    .catch(() => false);
  notes.push(`Enter sends the message: ${sent}`);

  // Shift+Enter must not send.
  await composer.fill("换行不发送");
  await composer.press("Shift+Enter");
  await page.waitForTimeout(300);
  const boxValue = await composer.inputValue();
  notes.push(`Shift+Enter keeps the draft in the composer: ${boxValue.includes("换行不发送")}`);
  await composer.fill("");

  // Opening the search palette and dialog focus trap.
  await page.keyboard.press("Control+K");
  await page.waitForTimeout(400);
  const trapped = await page.evaluate(() => {
    const active = document.activeElement;
    const dialog = document.querySelector("dialog[open], [role=dialog]");
    return {
      inDialog: dialog !== null && active !== null && dialog.contains(active),
      focused: active instanceof HTMLElement ? `${active.tagName.toLowerCase()} ${active.getAttribute("aria-label") ?? ""}` : "none",
    };
  });
  notes.push(`search palette focus lands inside the dialog: ${JSON.stringify(trapped)}`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const paletteClosed = await page.getByRole("dialog", { name: "全局对话消息搜索" }).isHidden().catch(() => false);
  notes.push(`search palette hidden after Escape: ${paletteClosed}`);
});

test("loading and failure states", async ({ page }) => {
  // Loading: hold every API answer for a while and look at the skeletons.
  await page.route("**/api/v1/**", async (route) => {
    await new Promise<void>((done) => setTimeout(done, 3_000));
    await route.continue().catch(() => undefined);
  });
  await page.goto(`${baseUrl()}/chat/main`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(700);
  await shoot(page, "state-loading-chat");
  await page.goto(`${baseUrl()}/settings/general`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(700);
  await shoot(page, "state-loading-settings");
  await page.unroute("**/api/v1/**");

  // Failure: every API answer is a 500.
  await page.route("**/api/v1/**", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) })
  );
  for (const [screen, path] of [
    ["state-error-chat", "/chat/main"],
    ["state-error-settings", "/settings/general"],
    ["state-error-bots", "/settings/bots"],
  ] as const) {
    await page.goto(`${baseUrl()}${path}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1_200);
    await shoot(page, screen);
  }
  await page.unroute("**/api/v1/**");

  // Offline: the socket drops and the connection banner shows up.
  await ensureSession(page);
  await page.context().setOffline(true);
  await page.waitForTimeout(1_500);
  await shoot(page, "state-offline");
  await page.context().setOffline(false);

  // A link that goes nowhere.
  await page.goto(`${baseUrl()}/chat/does-not-exist`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  await shoot(page, "state-missing-bot");
});
