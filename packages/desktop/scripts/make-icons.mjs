#!/usr/bin/env node
// Render the checked-in logo SVGs with the Playwright Chromium used by e2e tests.
// The generated bitmap assets are checked in so packaging never depends on this script.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const desktopDir = join(here, "..");
const logoDir = join(root, "docs/design/logo");
const resourcesDir = join(desktopDir, "build-resources");
const iconsetDir = join(resourcesDir, "pibot.iconset");
const webPublicDir = join(root, "packages/web/public");
const desktopSourceDir = join(desktopDir, "src");
const require = createRequire(join(root, "tests/e2e/package.json"));
const { chromium } = require("@playwright/test");

const appSvg = readFileSync(join(logoDir, "app-icon.svg"), "utf8");
const fullSvg = readFileSync(join(logoDir, "app-icon-full.svg"), "utf8");
const markSvg = readFileSync(join(logoDir, "mark.svg"), "utf8");
const traySvg = readFileSync(join(logoDir, "tray-template.svg"), "utf8");

mkdirSync(resourcesDir, { recursive: true });
mkdirSync(iconsetDir, { recursive: true });

function pageFor(svg, size, { rounded = false } = {}) {
  const clip = rounded ? `border-radius:${Math.round(size * 0.22)}px;overflow:hidden;` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:${size}px;height:${size}px;background:transparent}body{overflow:hidden}.icon{width:${size}px;height:${size}px;${clip}}svg{display:block;width:100%;height:100%}</style></head><body><div class="icon">${svg}</div></body></html>`;
}

async function render(page, svg, size, output, options = {}) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(pageFor(svg, size, options), { waitUntil: "load" });
  await page.screenshot({ path: output, omitBackground: true });
}

function pngSize(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(12) !== 0x49484452) {
    throw new Error("Expected a PNG image");
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function encodeIco(pngs) {
  const headerSize = 6;
  const directorySize = pngs.length * 16;
  let offset = headerSize + directorySize;
  const entries = [];
  for (const png of pngs) {
    const { width, height } = pngSize(png);
    if (width !== height || width > 256) throw new Error(`Invalid ICO image dimensions: ${width}x${height}`);
    entries.push({ width, height, bytes: png.length, offset });
    offset += png.length;
  }
  const output = Buffer.alloc(offset);
  output.writeUInt16LE(0, 0);
  output.writeUInt16LE(1, 2);
  output.writeUInt16LE(entries.length, 4);
  entries.forEach((entry, index) => {
    const at = headerSize + index * 16;
    output.writeUInt8(entry.width === 256 ? 0 : entry.width, at);
    output.writeUInt8(entry.height === 256 ? 0 : entry.height, at + 1);
    output.writeUInt8(0, at + 2);
    output.writeUInt8(0, at + 3);
    output.writeUInt16LE(1, at + 4);
    output.writeUInt16LE(32, at + 6);
    output.writeUInt32LE(entry.bytes, at + 8);
    output.writeUInt32LE(entry.offset, at + 12);
    pngs[index].copy(output, entry.offset);
  });
  return output;
}

const browserPath = process.env.CHROME_PATH ?? [
  join(process.env.HOME ?? "", "Library/Caches/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-mac-arm64/chrome-headless-shell"),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((candidate) => existsSync(candidate));
const browser = await chromium.launch({ headless: true, ...(browserPath === undefined ? {} : { executablePath: browserPath }) });
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });

  for (const size of [16, 32, 128, 256, 512]) {
    await render(page, appSvg, size, join(iconsetDir, `icon_${size}x${size}.png`));
    await render(page, appSvg, size * 2, join(iconsetDir, `icon_${size}x${size}@2x.png`));
  }

  const icoPngs = [];
  for (const size of [16, 24, 32, 48, 64, 128, 256]) {
    const output = join(resourcesDir, `.icon-${size}.png`);
    await render(page, appSvg, size, output);
    icoPngs.push(readFileSync(output));
  }
  writeFileSync(join(resourcesDir, "icon.ico"), encodeIco(icoPngs));
  for (const size of [512]) await render(page, appSvg, size, join(resourcesDir, "icon.png"));

  await render(page, traySvg, 16, join(desktopSourceDir, "trayTemplate.png"));
  await render(page, traySvg, 32, join(desktopSourceDir, "trayTemplate@2x.png"));
  await render(page, markSvg, 16, join(desktopSourceDir, "tray.png"));
  await render(page, markSvg, 32, join(desktopSourceDir, "tray@2x.png"));

  writeFileSync(join(webPublicDir, "icon.svg"), markSvg);
  await render(page, fullSvg, 192, join(webPublicDir, "icon-192.png"), { rounded: true });
  await render(page, fullSvg, 512, join(webPublicDir, "icon-512.png"), { rounded: true });
  await render(page, fullSvg, 512, join(webPublicDir, "icon-maskable-512.png"));
  await render(page, fullSvg, 180, join(webPublicDir, "apple-touch-icon.png"));
} finally {
  await browser.close();
}

if (process.platform === "darwin") {
  execFileSync("iconutil", ["-c", "icns", "-o", join(resourcesDir, "icon.icns"), iconsetDir], { stdio: "inherit" });
} else {
  console.warn("iconutil is only available on macOS; skipped icon.icns generation.");
}

console.log("Generated desktop and web icon assets.");
