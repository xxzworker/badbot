import { expect, test, type Page } from "@playwright/test";

// Classic's own bubble is a saturated blue with white text. markdown.css is imported after chat.css, so
// its same-weight rules (`.markdown-body a` -> --accent-ink, headings and table heads -> --ink) used to
// beat the bubble's white: a link the owner pasted was blue on blue (1.2:1 light, 2.2:1 dark), and the
// bubble's white inline-code chip whitened the code inside a fenced block on its white card.
// This sends one message and measures what the browser actually paints, in both themes and on a phone.

const PASSWORD = "correct horse battery";
const LINK = "http://203.0.113.44:8015/";
const MESSAGE = [
  `打开 ${LINK} 看看`,
  "",
  "### 部署清单",
  "",
  "| 服务 | 端口 |",
  "|---|---|",
  "| web | 8015 |",
  "",
  "```js",
  "const port = 8015;",
  "```",
].join("\n");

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

/**
 * WCAG contrast of each probe's text against what is painted behind it: the element's own and its
 * ancestors' backgrounds, translucent layers composited down to the first opaque one.
 */
async function contrasts(page: Page): Promise<Record<string, number>> {
  return page.evaluate((link) => {
    const parse = (value: string): [number, number, number, number] => {
      const match = /^rgba?\(([^)]+)\)$/.exec(value);
      if (match === null) throw new Error(`unparsed colour ${value}`);
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [parts[0], parts[1], parts[2], parts[3] ?? 1];
    };
    const over = (top: number[], bottom: number[]): number[] =>
      [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
    const luminance = (rgb: number[]): number => {
      const channel = (v: number): number => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
    };
    const painted = (el: Element): number[] => {
      const layers: number[][] = [];
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const colour = parse(getComputedStyle(node).backgroundColor);
        if (colour[3] === 0) continue;
        layers.push(colour);
        if (colour[3] === 1) break;
      }
      return layers.reduceRight<number[]>((below, layer) => over(layer, below), [255, 255, 255, 1]);
    };
    const ratio = (el: Element): number => {
      const background = painted(el);
      const text = over(parse(getComputedStyle(el).color), background);
      const [hi, lo] = [luminance(text), luminance(background)].sort((a, b) => b - a);
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
    const bubble = [...document.querySelectorAll(".user-bubble")].find((el) => el.textContent?.includes(link));
    if (bubble === undefined) throw new Error("the sent message has no bubble");
    const probe = (selector: string): Element => {
      const el = bubble.querySelector(selector);
      if (el === null) throw new Error(`no ${selector} in the bubble`);
      return el;
    };
    return {
      text: ratio(probe("p")),
      link: ratio(probe(`a[href="${link}"]`)),
      heading: ratio(probe("h3")),
      tableHead: ratio(probe("th")),
      fencedCode: ratio(probe(".code-block code")),
    };
  }, LINK);
}

test("classic: a link, heading, table head and fenced code in the owner's bubble stay readable", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pibot.uiStyle", "classic"));
  await login(page);
  await page.goto(`${baseUrl()}/chat/main`, { waitUntil: "networkidle" });
  await page.getByLabel("消息输入框").fill(MESSAGE);
  await page.getByLabel("消息输入框").press("Enter");
  const bubble = page.locator(".user-bubble").filter({ hasText: LINK }).last();
  await expect(bubble.locator(".code-block code")).toBeVisible({ timeout: 15_000 });

  for (const theme of ["light", "dark"] as const) {
    for (const width of [1280, 390]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const measured = await contrasts(page);
      // The bubble's white body text on its blue is the bar: nothing inside may read worse than 4.5:1.
      for (const [part, value] of Object.entries(measured)) {
        expect(value, `${theme} ${width}px ${part} ${JSON.stringify(measured)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});
