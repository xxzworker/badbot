import { expect, test, type Page } from "@playwright/test";

function baseUrl(): string {
  const value = process.env["PIBOT_E2E_BASE_URL"];
  if (value === undefined) throw new Error("PIBOT_E2E_BASE_URL was not set by global setup");
  return value;
}

async function openScenario(page: Page, style: "classic" | "modern"): Promise<void> {
  await page.addInitScript((s) => {
    localStorage.setItem("pibot.uiStyle", s);
    localStorage.setItem("pibot.theme", "light");
  }, style);
  await page.goto(`${baseUrl()}/chat/bot-guanjia?scenario=file-cards`, { waitUntil: "networkidle" });
  await expect(page.locator(".assistant-message-container .file-card").first()).toBeVisible();
}

for (const style of ["classic", "modern"] as const) {
  test.describe(`${style} desktop file preview`, () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test("unifies viewer shell across image, PDF, markdown, code, text, and unsupported downloads", async ({ page }) => {
      await openScenario(page, style);

      // 1. Unsupported files: direct download links, never open DocumentModal
      for (const name of ["project-spec.docx", "release-bundle.zip"]) {
        const card = page.locator(".assistant-message-container a.file-card").filter({ hasText: name });
        await expect(card).toBeVisible();
        await expect(card).toContainText("下载");
        await expect(card).toHaveAttribute("download", name);
        const [download] = await Promise.all([page.waitForEvent("download"), card.click()]);
        expect(download.suggestedFilename()).toBe(name);
        await expect(page.locator("dialog.document-modal[open]")).toHaveCount(0);
      }

      // 2. PDF: unified header, no "新标签页打开", no "复制"
      const pdfViewerEnabled = await page.evaluate(() => navigator.pdfViewerEnabled !== false);
      const pdfCard = page.locator(".assistant-message-container .file-card--previewable").filter({ hasText: "architecture-review.pdf" });
      await expect(pdfCard).toContainText("查看");
      await pdfCard.click();
      const modal = page.locator("dialog.document-modal[open]");
      await expect(modal).toBeVisible();
      await expect(modal.locator(".file-viewer-title")).toHaveText("architecture-review.pdf");
      await expect(modal.locator(".file-viewer-meta")).toHaveText("PDF · 240.0 KB");
      await expect(modal.locator(".file-viewer-head").getByRole("link", { name: /下载/ })).toBeVisible();
      await expect(modal.getByRole("button", { name: "关闭预览" })).toBeVisible();
      await expect(modal.getByText("新标签页打开")).toHaveCount(0);
      await expect(modal.getByRole("button", { name: /复制/ })).toHaveCount(0);

      if (pdfViewerEnabled) {
        const iframeSrc = await modal.locator("iframe.document-modal-pdf").getAttribute("src");
        expect(iframeSrc).toMatch(/^blob:.*#toolbar=0&navpanes=0&view=FitH$/);
      } else {
        await expect(modal.locator(".document-modal-pdf-fallback")).toBeVisible();
      }

      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);

      // 3. Markdown: renders chat markdown styles, Copy + Download, backdrop click closes
      const mdCard = page.locator(".assistant-message-container .file-card--previewable").filter({ hasText: "release-notes.md" });
      await mdCard.click();
      await expect(modal).toBeVisible();
      await expect(modal.locator(".file-viewer-title")).toHaveText("release-notes.md");
      await expect(modal.locator(".file-viewer-meta")).toHaveText("Markdown · 4.2 KB");
      await expect(modal.locator(".file-viewer-head").getByRole("button", { name: "复制文档内容" })).toBeVisible();
      await expect(modal.locator(".document-modal-markdown.markdown-body h1")).toHaveText("发布说明 v1.8.0");
      await expect(modal.locator(".document-modal-markdown table")).toBeVisible();

      // Click dark backdrop margin to the left of the centered sheet
      await modal.locator(".document-modal__body").click({ position: { x: 16, y: 80 } });
      await expect(modal).toHaveCount(0);

      // 4. Code: line numbers stay aligned, long line scrolls horizontally inside body, header stays fixed
      const codeCard = page.locator(".assistant-message-container .file-card--previewable").filter({ hasText: "worker.ts" });
      await codeCard.click();
      await expect(modal).toBeVisible();
      await expect(modal.locator(".file-viewer-meta")).toHaveText("TypeScript · 3.1 KB");
      await expect(modal.locator(".document-modal-line-number").first()).toBeVisible();

      const metrics = await modal.evaluate((el) => {
        const head = el.querySelector(".file-viewer-head") as HTMLElement;
        const pre = el.querySelector(".document-modal-code-content") as HTMLElement;
        const gutter = el.querySelector(".document-modal-code-gutter") as HTMLElement;
        const firstLine = el.querySelector(".document-modal-line-number") as HTMLElement;
        const lineCount = el.querySelectorAll(".document-modal-line-number").length;
        const headerRect = head.getBoundingClientRect();
        const preBefore = pre.scrollLeft;
        pre.scrollLeft = 120;
        const preAfter = pre.scrollLeft;
        const headerRectAfter = head.getBoundingClientRect();
        return {
          overflowX: pre.scrollWidth > pre.clientWidth,
          preScrolled: preAfter > preBefore,
          headerMoved: Math.abs(headerRect.left - headerRectAfter.left) > 0.5,
          lineCount,
          firstLineHeight: firstLine.getBoundingClientRect().height,
          preLineHeight: parseFloat(getComputedStyle(pre).lineHeight),
          gutterPaddingTop: parseFloat(getComputedStyle(gutter).paddingTop),
          prePaddingTop: parseFloat(getComputedStyle(pre).paddingTop),
        };
      });
      expect(metrics.overflowX).toBe(true);
      expect(metrics.preScrolled).toBe(true);
      expect(metrics.headerMoved).toBe(false);
      expect(metrics.lineCount).toBeGreaterThan(25);
      expect(Math.abs(metrics.firstLineHeight - metrics.preLineHeight)).toBeLessThan(1);
      expect(metrics.gutterPaddingTop).toBe(metrics.prePaddingTop);

      await modal.getByRole("button", { name: "关闭预览" }).click();
      await expect(modal).toHaveCount(0);

      // 5. Image LightBox shares the same .file-viewer-head chrome
      await page.locator(".message-attachment-thumb").first().click();
      const lightbox = page.locator(".lightbox-overlay");
      await expect(lightbox).toBeVisible();
      await expect(lightbox.locator(".file-viewer-head")).toBeVisible();
      await expect(lightbox.locator(".lightbox-counter")).toContainText("架构示意图.svg");
      await expect(lightbox.getByRole("link", { name: "下载原图" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(lightbox).toHaveCount(0);
    });

    test("renders PDF iframe with hidden native chrome params when pdfViewerEnabled is true", async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, get: () => true });
      });
      await openScenario(page, style);
      await page.locator(".assistant-message-container .file-card--previewable").filter({ hasText: "architecture-review.pdf" }).click();
      const modal = page.locator("dialog.document-modal[open]");
      await expect(modal.locator("iframe.document-modal-pdf")).toBeVisible();
      const iframeSrc = await modal.locator("iframe.document-modal-pdf").getAttribute("src");
      expect(iframeSrc).toMatch(/^blob:.*#toolbar=0&navpanes=0&view=FitH$/);
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);
    });
  });

  test.describe(`${style} phone file preview (390px)`, () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("renders clean PDF fallback card and keeps code/lightbox within 390px", async ({ page }) => {
      await openScenario(page, style);

      // PDF shows clean fallback card instead of iframe on phone width
      await page.locator(".assistant-message-container .file-card--previewable").filter({ hasText: "architecture-review.pdf" }).click();
      const modal = page.locator("dialog.document-modal[open]");
      await expect(modal).toBeVisible();
      await expect(modal.locator("iframe")).toHaveCount(0);
      const fallback = modal.locator(".document-modal-pdf-fallback");
      await expect(fallback).toBeVisible();
      await expect(fallback).toContainText("architecture-review.pdf");
      await expect(fallback).toContainText("PDF · 240.0 KB");
      await expect(fallback.getByRole("link", { name: "下载" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);

      // Code preview stays inside 390px while inner code pre scrolls horizontally
      await page.locator(".assistant-message-container .file-card--previewable").filter({ hasText: "worker.ts" }).click();
      await expect(modal).toBeVisible();
      await expect(modal.locator(".document-modal-code-content")).toBeVisible();
      const codeLayout = await modal.evaluate((el) => {
        const head = el.querySelector(".file-viewer-head") as HTMLElement;
        const pre = el.querySelector(".document-modal-code-content") as HTMLElement;
        return {
          headRight: head.getBoundingClientRect().right,
          preOverflowX: pre.scrollWidth > pre.clientWidth,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(codeLayout.headRight).toBeLessThanOrEqual(390.5);
      expect(codeLayout.preOverflowX).toBe(true);
      expect(codeLayout.docOverflowX).toBe(0);
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);

      // LightBox actions fit within 390px on phone
      await page.locator(".message-attachment-thumb").first().click();
      const lightbox = page.locator(".lightbox-overlay");
      await expect(lightbox).toBeVisible();
      const actionsRect = await lightbox.locator(".lightbox-actions").evaluate((el) => el.getBoundingClientRect());
      expect(actionsRect.right).toBeLessThanOrEqual(390.5);
      await page.keyboard.press("Escape");
      await expect(lightbox).toHaveCount(0);
    });
  });
}
