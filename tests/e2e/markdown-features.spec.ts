import { test, expect } from "@playwright/test";

// Code highlighting and math load as optional chunks once a message needs them (utils/markdown.ts).
// When Prism's grammars shared a chunk with its core they ran first, the chunk failed with
// "Prism is not defined", and the stale-shell recovery in main.tsx reloaded every fresh tab once,
// after which code blocks stayed plain.

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

test("a chat with code blocks highlights them without reloading the page", async ({ page }) => {
  const preloadErrors: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem("pibot.uiStyle", "modern");
    window.addEventListener("vite:preloadError", (event) => {
      const payload = (event as Event & { payload?: unknown }).payload;
      console.log(`preload-error ${payload instanceof Error ? payload.message : String(payload)}`);
    });
  });
  page.on("console", (message) => {
    if (message.text().startsWith("preload-error")) preloadErrors.push(message.text());
  });
  let loads = 0;
  page.on("load", () => {
    loads += 1;
  });

  await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=tools-folded`);
  await expect(page.locator(".chat-main")).toBeVisible();
  await expect(page.locator(".markdown-body pre code .token").first()).toBeVisible();
  // Give a late chunk failure time to reload the tab, as it used to right after the first paint.
  await page.waitForTimeout(1500);

  expect(preloadErrors).toEqual([]);
  expect(loads).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem("pibot:stale-shell-reload"))).toBeNull();
});
