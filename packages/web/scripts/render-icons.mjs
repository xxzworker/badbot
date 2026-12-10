#!/usr/bin/env node
// One-off icon renderer (not part of the build).
// Usage: node scripts/render-icons.mjs
// Requires the Playwright Chromium build; override with CHROME_PATH.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");
const chrome =
  process.env["CHROME_PATH"] ??
  join(
    process.env["HOME"] ?? "",
    "Library/Caches/ms-playwright/chromium-1247/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );

const svg = readFileSync(join(publicDir, "icon.svg"), "utf8");
const background = "#f7f3ec";
const padding = 0.16;

function page(size) {
  const inner = Math.round(size * (1 - padding * 2));
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; width: ${size}px; height: ${size}px; background: ${background}; }
  body { display: flex; align-items: center; justify-content: center; }
  svg { width: ${inner}px; height: ${inner}px; display: block; }
</style></head><body>${svg}</body></html>`;
}

const dir = mkdtempSync(join(tmpdir(), "pibot-icons-"));
try {
  for (const [name, size] of [
    ["apple-touch-icon.png", 180],
    ["icon-192.png", 192],
    ["icon-512.png", 512],
  ]) {
    const htmlPath = join(dir, `${String(size)}.html`);
    const out = join(publicDir, name);
    writeFileSync(htmlPath, page(size));
    execFileSync(chrome, [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--window-size=${String(size)},${String(size)}`,
      `--screenshot=${out}`,
      `file://${htmlPath}`,
    ]);
    console.log(`wrote ${name}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
