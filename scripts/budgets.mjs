#!/usr/bin/env node
// Size and startup budgets (release-plan 6.5). Run after `pnpm build`:
//
//   node scripts/budgets.mjs
//
// Exits non-zero when any budget is exceeded and prints measured value vs limit.
//
// Baselines measured 2026-11-08 on Apple M1 Pro (arm64, macOS 26, Node 22.23.2), main at eda79c9:
//   web first screen   211.74 KB gzip  -> limit = x1.10, rounded up to KB
//   web all JS         299.10 KB gzip  -> limit = x1.10, rounded up to KB
//   server ready       852 ms (median of 3)  -> limit = x1.25 (CI machines are noisy)
//   server RSS         189 MB (median of 3)  -> limit = x1.25
// When a perf task lowers a number, lower the limit in the same commit; never raise one silently.
// 2026-11-12: web all JS +56 KB for noVNC (MPL-2.0, ~55 KB gzip), a chunk only the browser screen page
//   (/browser) loads; the first screen does not change. 330 -> 386.
// 2026-11-23: web all JS +~8 KB net after the provider-mark sprite and the noVNC deflator stub:
//   modal/page chunks split out of the entry (each compresses alone) and the helper screen strip. 386 -> 396.
// 2026-12-02: web all JS had grown to 401.9 KB with features (bot library, lightbox, branding, app split);
//   stubbing noVNC's password/key handshake (pibot's x11vnc runs -nopw) brought it to 395.2. Limit unchanged.
// 2026-12-10: web all JS 401.0 KB after the Telegram/飞书 pairing QR (uqr, ~4.4 KB, its own lazy chunk) and the
//   lazy markdown chunk; the owner approved 396 -> 405 instead of dropping the QR.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export const LIMITS = {
  webFirstScreenKb: 233,
  webTotalJsKb: 405,
  serverReadyMs: 1065,
  serverRssMb: 237,
};

/** Wall time swings 2x on a loaded machine or a CI runner; it is printed but never fails the run. */
const ADVISORY = new Set(["serverReadyMs"]);

const STARTUP_RUNS = 3;
const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const WEB_DIST = join(ROOT_DIR, "packages/web/dist");
const STARTUP_MODULE = join(ROOT_DIR, "packages/server/dist/runtime/startup.js");

/** gzip level 9 so the number does not depend on the build tool's own report. */
export function gzipBytes(buffer) {
  return gzipSync(buffer, { level: 9 }).length;
}

/**
 * JS and CSS files the entry HTML loads directly (script, modulepreload, stylesheet).
 * Lazy chunks are not listed here on purpose: they are not on the first-screen path.
 * @param {string} html
 * @returns {string[]} paths relative to the dist root, in document order, unique
 */
export function entryAssets(html) {
  const found = [];
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    if (/<link\b/.test(tag) && !/\brel="(?:stylesheet|modulepreload)"/.test(tag)) continue;
    const ref = /\b(?:src|href)="([^"]+)"/.exec(tag)?.[1];
    if (ref === undefined || !/\.(?:js|css)(?:\?.*)?$/.test(ref) || /^[a-z]+:\/\//i.test(ref)) continue;
    found.push(ref.replace(/^\//, "").replace(/\?.*$/, ""));
  }
  return [...new Set(found)];
}

/** @param {number[]} values */
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {Record<string, number>} measured
 * @param {Record<string, number>} limits same keys as measured
 * @returns {{ key: string, value: number, limit: number, ok: boolean }[]}
 */
export function evaluate(measured, limits) {
  return Object.entries(limits).map(([key, limit]) => {
    const value = measured[key];
    return { key, value, limit, ok: value !== undefined && value <= limit };
  });
}

/** @param {string} distDir */
export function measureWeb(distDir) {
  const html = readFileSync(join(distDir, "index.html"), "utf8");
  const kb = (/** @type {number} */ bytes) => bytes / 1024;
  const firstScreen = entryAssets(html).reduce((sum, file) => sum + gzipBytes(readFileSync(join(distDir, file))), 0);
  const assets = join(distDir, "assets");
  const totalJs = readdirSync(assets)
    .filter((file) => file.endsWith(".js"))
    .reduce((sum, file) => sum + gzipBytes(readFileSync(join(assets, file))), 0);
  return { webFirstScreenKb: kb(firstScreen), webTotalJsKb: kb(totalJs) };
}

/**
 * Child process body: boot the real server with the fake model and report time-to-ready and RSS.
 * `import()` alone costs ~1 ms (core and Fastify load inside startServer), so it is not a useful budget.
 */
const CHILD_SOURCE = `
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
const t0 = performance.now();
const startup = await import(process.env.BUDGET_STARTUP_MODULE);
const port = await new Promise((resolve) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const dir = mkdtempSync(join(tmpdir(), "pibot-budget-"));
Object.assign(process.env, {
  PIBOT_DATA_DIR: dir, PIBOT_FAKE_MODEL: "1", PIBOT_HOST: "127.0.0.1", PIBOT_PORT: String(port),
  PIBOT_WORKSPACE: join(dir, "workspace"), PIBOT_WEB_DIR: join(dir, "no-web"),
});
const server = await startup.startServer({ handleSignals: false });
const readyMs = performance.now() - t0;
const rssMb = process.memoryUsage().rss / 1048576;
console.log("BUDGET_RESULT " + JSON.stringify({ readyMs, rssMb }));
await server.close();
process.exit(0);
`;

function measureServerOnce() {
  const scratch = mkdtempSync(join(tmpdir(), "pibot-budget-run-"));
  try {
    // admin.js inspects argv[1] to detect "run as main", so the module path travels in the env.
    const env = { ...process.env, PIBOT_TOKEN: "", PIBOT_LOCAL_LOGIN: "", BUDGET_STARTUP_MODULE: pathToFileURL(STARTUP_MODULE).href };
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD_SOURCE], {
      cwd: scratch,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    const line = run.stdout.split("\n").find((l) => l.startsWith("BUDGET_RESULT "));
    if (run.status !== 0 || line === undefined) {
      throw new Error(`server startup probe failed (status ${run.status}):\n${run.stderr || run.stdout}`);
    }
    return JSON.parse(line.slice("BUDGET_RESULT ".length));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function measureServer() {
  const runs = Array.from({ length: STARTUP_RUNS }, measureServerOnce);
  return { serverReadyMs: median(runs.map((r) => r.readyMs)), serverRssMb: median(runs.map((r) => r.rssMb)) };
}

const UNITS = { webFirstScreenKb: "KB", webTotalJsKb: "KB", serverReadyMs: "ms", serverRssMb: "MB" };
const LABELS = {
  webFirstScreenKb: "web first screen (gzip JS+CSS)",
  webTotalJsKb: "web all JS (gzip)",
  serverReadyMs: "server time to ready (median)",
  serverRssMb: "server RSS at ready (median)",
};

function main() {
  for (const [what, path] of [["web build", join(WEB_DIST, "index.html")], ["server build", STARTUP_MODULE]]) {
    if (!existsSync(path)) {
      console.error(`budgets: ${what} is missing (${path}); run pnpm build first`);
      process.exit(2);
    }
  }
  const measured = { ...measureWeb(WEB_DIST), ...measureServer() };
  const results = evaluate(measured, LIMITS);
  for (const { key, value, limit, ok } of results) {
    console.log(`${ok ? "ok  " : ADVISORY.has(key) ? "warn" : "FAIL"} ${LABELS[key].padEnd(34)} ${value.toFixed(1).padStart(8)} ${UNITS[key]}  (limit ${limit})`);
  }
  if (results.some((r) => !r.ok && !ADVISORY.has(r.key))) {
    console.error("budgets: over budget. Fix the regression, or (with the owner's agreement) update LIMITS and the baseline comment.");
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
