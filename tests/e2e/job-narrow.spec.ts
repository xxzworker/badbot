import { test, expect, type Page } from "@playwright/test";

// Background-job UI on a phone: the running-job card above the composer and the job modal must fit
// the screen whatever the job says. The job-notices scenario carries a coding agent's token counter
// (which once crushed the card's title and ran past the screen edge), a command with nowhere to
// break, and finished-job notes that end on a long path.

const WIDTHS = [414, 375, 360, 320];
const HEIGHT = 800;

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

/** Everything inside `container` that ends past its right edge, plus the page's own overflow. */
async function overflowOf(page: Page, container: string): Promise<{ page: number; past: string[]; title: number }> {
  return page.evaluate((selector) => {
    const box = document.querySelector(selector);
    if (box === null) throw new Error(`${selector} not on screen`);
    const edge = box.getBoundingClientRect().right;
    const past = Array.from(box.querySelectorAll("*"))
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.right > edge + 1;
      })
      .map((el) => `${el.tagName.toLowerCase()}.${String((el as HTMLElement).className)} ends at ${Math.round(el.getBoundingClientRect().right)} > ${Math.round(edge)}`);
    const title = document.querySelector(".job-chip-title");
    return {
      page: document.documentElement.scrollWidth - window.innerWidth,
      past,
      title: title === null ? 0 : Math.round(title.getBoundingClientRect().width),
    };
  }, container);
}

for (const style of ["modern", "classic"] as const) {
  test.describe(`background jobs on a phone (${style})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript((value) => localStorage.setItem("pibot.uiStyle", value), style);
      await page.setViewportSize({ width: WIDTHS[0] ?? 414, height: HEIGHT });
      await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=job-notices`);
      await expect(page.locator(".job-chip")).toBeVisible();
    });

    test("the running-job card stays inside the screen and keeps its title", async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await settle(page);
        const card = await overflowOf(page, ".job-chip");
        expect(card.page, `${width}px: no horizontal page overflow`).toBeLessThanOrEqual(0);
        expect(card.past, `${width}px: nothing runs past the card`).toEqual([]);
        expect(card.title, `${width}px: the title keeps a few characters`).toBeGreaterThanOrEqual(40);
        const stream = await overflowOf(page, ".chat-main");
        expect(stream.past.filter((line) => line.includes("turn-closing")), `${width}px: job notes wrap`).toEqual([]);
      }
    });

    test("the job modal keeps its close button on screen", async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT });
        await page.locator(".job-chip").click();
        const close = page.locator(".ui-modal__head .ui-icon-btn");
        await expect(close).toBeVisible();
        await settle(page);
        const head = await overflowOf(page, ".ui-modal__panel");
        expect(head.past, `${width}px: nothing runs past the modal panel`).toEqual([]);
        const right = await close.evaluate((el) => el.getBoundingClientRect().right);
        expect(right, `${width}px: close button inside the screen`).toBeLessThanOrEqual(width);
        await close.click();
        await expect(page.locator(".ui-modal__panel")).toHaveCount(0);
      }
    });
  });
}
