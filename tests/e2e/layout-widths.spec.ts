import { test, expect, type Page } from "@playwright/test";

// Layout sweep (modern style): at every width from 320px to 1600px the chat list and the chat are either
// two full columns side by side (926px and up) or separate pages with exactly one on screen. Widths are
// changed on a live page, the way dragging a window does, so state left over from the previous width shows.

const NARROW_MAX = 925;
const HEIGHT = 800;

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

interface Box {
  left: number;
  right: number;
  width: number;
  shown: boolean;
}

interface Measure {
  list: Box | null;
  chat: Box | null;
  backdrop: boolean;
  overflow: number;
  /** Width of the first chat-list row, 0 when there is none. */
  row: number;
  url: string;
}

async function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const el = document.querySelector(selector);
      if (el === null) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const onScreen = rect.right > 1 && rect.left < window.innerWidth - 1;
      return {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        shown: style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0.99 && onScreen,
      };
    };
    const backdrop = document.querySelector(".sidebar-backdrop");
    const row = document.querySelector(".rail-bot-row");
    return {
      list: box(".sidebar"),
      chat: box(".chat-main"),
      backdrop: backdrop !== null && getComputedStyle(backdrop).display !== "none",
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      row: row === null ? 0 : Math.round(row.getBoundingClientRect().width),
      url: window.location.pathname,
    };
  });
}

function describe(width: number, m: Measure): string {
  return `${width}px ${JSON.stringify(m)}`;
}

function expectLayout(width: number, m: Measure): void {
  const where = describe(width, m);
  expect(m.list, where).not.toBeNull();
  expect(m.chat, where).not.toBeNull();
  expect(m.backdrop, `no dimmed backdrop behind a half-open list: ${where}`).toBe(false);
  expect(m.overflow, `no horizontal overflow: ${where}`).toBeLessThanOrEqual(0);
  const list = m.list as Box;
  const chat = m.chat as Box;
  if (width <= NARROW_MAX) {
    expect([list.shown, chat.shown].filter(Boolean).length, `exactly one page: ${where}`).toBe(1);
    const page = list.shown ? list : chat;
    expect(page.left, where).toBeLessThanOrEqual(0);
    expect(page.right, where).toBeGreaterThanOrEqual(width);
    if (list.shown && m.row > 0) expect(m.row, `list rows fill the page: ${where}`).toBeGreaterThanOrEqual(width - 24);
  } else {
    expect(list.shown && chat.shown, `list and chat both shown: ${where}`).toBe(true);
    expect(list.left, where).toBeGreaterThanOrEqual(0);
    expect(list.width, where).toBeGreaterThanOrEqual(300);
    expect(chat.left, `chat starts after the list: ${where}`).toBeGreaterThanOrEqual(list.right - 1);
    expect(chat.right, where).toBeLessThanOrEqual(width);
    expect(chat.width, where).toBeGreaterThanOrEqual(500);
  }
}

/** Every 8px, plus both sides of each breakpoint the stylesheets and hooks know. */
function widths(from: number, to: number): number[] {
  const set = new Set<number>();
  for (let w = 320; w <= 1600; w += 8) set.add(w);
  for (const edge of [600, 601, 768, 769, 925, 926, 1359, 1360]) for (const d of [-1, 0, 1]) set.add(edge + d);
  const sorted = [...set].filter((w) => w >= 320 && w <= 1600).sort((a, b) => a - b);
  return from <= to ? sorted : sorted.reverse();
}

async function sweep(page: Page, from: number, to: number): Promise<void> {
  for (const width of widths(from, to)) {
    await page.setViewportSize({ width, height: HEIGHT });
    // Motion is off for the sweep (reduced motion), so one frame is enough for layout to settle.
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expectLayout(width, await measure(page));
  }
}

test.describe("layout sweep 320-1600px", () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "modern"));
  });

  test("a chat opened wide, shrunk to a phone and widened again", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1600, height: HEIGHT });
    await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`);
    await expect(page.locator(".chat-main")).toBeVisible();
    await sweep(page, 1600, 320);
    await sweep(page, 320, 1600);
  });

  test("the list page of a phone, widened into side by side and shrunk back", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 320, height: HEIGHT });
    await page.goto(`${baseUrl()}/?scenario=tools-folded`);
    await expect(page.locator(".sidebar")).toBeVisible();
    await sweep(page, 320, 1600);
    await sweep(page, 1600, 320);
  });
});

test.describe("layout crossings with motion", () => {
  // The page slide and the list slide run for 300ms after a crossing; once they are over the layout must be
  // exactly the one the width asks for, with nothing left half-way.
  const CROSSINGS = [1000, 927, 926, 925, 924, 800, 769, 768, 767, 601, 600, 599, 400, 599, 601, 767, 769, 924, 925, 926, 927, 1000];

  for (const [name, path, start] of [
    ["chat", "/chat/bot-guanjia?scenario=tools-folded", 1000],
    ["list", "/?scenario=tools-folded", 400],
  ] as const) {
    test(`${name} settles after every crossing`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "modern"));
      await page.setViewportSize({ width: start, height: HEIGHT });
      await page.goto(`${baseUrl()}${path}`);
      await expect(page.locator(".chat-main")).toBeAttached();
      for (const width of CROSSINGS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await page.waitForTimeout(450);
        expectLayout(width, await measure(page));
      }
    });
  }
});

