#!/usr/bin/env node
/**
 * Generic, brand-agnostic, idempotent post-build asset processor for packages/web/dist.
 *
 * What it does:
 * 1. Optionally appends a deploy/cache-bust tag (from `--tag <tag>` or `PIBOT_ASSET_TAG`)
 *    to `assets/*.js` and `assets/*.css`, rewriting references in `index.html` and assets.
 *    Idempotent: re-running with the same or a new tag replaces the previous tag instead of
 *    stacking suffixes (`-h1` never becomes `-h1-h1`).
 * 2. Removes stale `.br`/`.gz` sidecars and rebuilds Brotli (q=11) + Gzip (level=9) copies
 *    for `.js`, `.css` and `.svg` files >= 1024 bytes.
 * 3. Stamps `CACHE_NAME` in `sw.js` from the sorted asset file list (+ tag) so browsers
 *    pick up the new shell cache deterministically.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const MARKER_RE = /--tag-([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})(\.(?:js|css))$/;
const PRECOMPRESS_RE = /\.(js|css|svg)$/;
const MIN_COMPRESS_BYTES = 1024;

export function parseTag(raw) {
  if (raw === undefined || raw === null) return "";
  const trimmed = String(raw).trim();
  if (trimmed === "") return "";
  if (!TAG_RE.test(trimmed)) {
    throw new Error(`Invalid asset tag "${trimmed}": expected 1..32 alphanumeric, hyphen, or underscore characters.`);
  }
  return trimmed;
}

/**
 * Computes the target asset filename for a given tag.
 * Uses `--tag-<tag>` right before `.js`/`.css` so any prior tag can be stripped cleanly on re-run.
 */
export function taggedAssetName(fileName, tag) {
  const stripped = fileName.replace(MARKER_RE, "$2");
  if (tag === "") return stripped;
  const dot = stripped.lastIndexOf(".");
  if (dot <= 0) return stripped;
  return `${stripped.slice(0, dot)}--tag-${tag}${stripped.slice(dot)}`;
}

function collectFiles(rootDir, rel = "") {
  const full = rel === "" ? rootDir : join(rootDir, rel);
  const out = [];
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...collectFiles(rootDir, childRel));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out.sort();
}

export function runPostbuildAssets({ distDir, tag = "" }) {
  const root = resolve(distDir);
  if (!existsSync(root)) {
    throw new Error(`Dist directory not found: ${root}`);
  }
  const cleanTag = parseTag(tag);
  const assetsDir = join(root, "assets");
  const renames = new Map();

  if (existsSync(assetsDir)) {
    const entries = readdirSync(assetsDir).sort();
    for (const fileName of entries) {
      if (!/\.(js|css)$/.test(fileName)) continue;
      const nextName = taggedAssetName(fileName, cleanTag);
      if (nextName === fileName) continue;
      renames.set(fileName, nextName);
    }

    // Remove stale compressed sidecars for files being renamed before renaming.
    for (const oldName of renames.keys()) {
      for (const suffix of [".br", ".gz"]) {
        const sidecar = join(assetsDir, `${oldName}${suffix}`);
        if (existsSync(sidecar)) rmSync(sidecar);
      }
    }

    for (const [oldName, nextName] of renames) {
      renameSync(join(assetsDir, oldName), join(assetsDir, nextName));
    }

    // Rewrite references inside index.html and all assets/*.{js,css}.
    if (renames.size > 0) {
      const rewriteFile = (filePath) => {
        if (!existsSync(filePath)) return;
        let text = readFileSync(filePath, "utf8");
        let changed = false;
        for (const [oldName, nextName] of renames) {
          if (text.includes(oldName)) {
            text = text.replaceAll(oldName, nextName);
            changed = true;
          }
        }
        if (changed) writeFileSync(filePath, text);
      };
      rewriteFile(join(root, "index.html"));
      for (const fileName of readdirSync(assetsDir).sort()) {
        if (/\.(js|css)$/.test(fileName)) {
          rewriteFile(join(assetsDir, fileName));
        }
      }
    }
  }

  // Remove orphaned .br/.gz sidecars whose base file no longer exists, and rebuild sidecars.
  const allFiles = collectFiles(root);
  for (const rel of allFiles) {
    if (rel.endsWith(".br") || rel.endsWith(".gz")) {
      const base = rel.slice(0, -3);
      if (!existsSync(join(root, base))) {
        rmSync(join(root, rel));
      }
    }
  }

  let compressedCount = 0;
  for (const rel of collectFiles(root)) {
    if (!PRECOMPRESS_RE.test(rel)) continue;
    if (basename(rel) === "sw.js") continue;
    const full = join(root, rel);
    const bytes = readFileSync(full);
    if (bytes.length < MIN_COMPRESS_BYTES) continue;
    writeFileSync(
      `${full}.br`,
      brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
    );
    writeFileSync(`${full}.gz`, gzipSync(bytes, { level: 9 }));
    compressedCount += 1;
  }

  // Stamp sw.js CACHE_NAME deterministically from the final asset list.
  const swPath = join(root, "sw.js");
  let cacheName = null;
  if (existsSync(swPath)) {
    const manifestFiles = collectFiles(root).filter(
      (rel) => !rel.endsWith(".br") && !rel.endsWith(".gz") && rel !== "sw.js",
    );
    const hash = createHash("sha256")
      .update(`${cleanTag}\n${manifestFiles.join("\n")}`)
      .digest("hex")
      .slice(0, 12);
    cacheName = `pibot-shell-${hash}`;
    const source = readFileSync(swPath, "utf8");
    const stamped = source.replace(
      /const CACHE_NAME = "pibot-shell-[^"]*";/,
      `const CACHE_NAME = "${cacheName}";`,
    );
    if (stamped === source && !source.includes(`const CACHE_NAME = "${cacheName}";`)) {
      throw new Error("sw.js: CACHE_NAME not found");
    }
    if (stamped !== source) writeFileSync(swPath, stamped);
  }

  return {
    distDir: root,
    tag: cleanTag,
    renamed: renames.size,
    compressed: compressedCount,
    cacheName,
  };
}

function parseArgs(argv) {
  let distDir = fileURLToPath(new URL("../packages/web/dist", import.meta.url));
  let tag = process.env["PIBOT_ASSET_TAG"] ?? "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1] !== undefined) {
      distDir = argv[++i];
    } else if (arg?.startsWith("--dir=")) {
      distDir = arg.slice("--dir=".length);
    } else if (arg === "--tag" && argv[i + 1] !== undefined) {
      tag = argv[++i];
    } else if (arg?.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length);
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node scripts/postbuild-assets.mjs [--dir <distDir>] [--tag <tag>]\n" +
          "Env:   PIBOT_ASSET_TAG=<tag>\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { distDir, tag };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const result = runPostbuildAssets(args);
  process.stdout.write(
    `postbuild-assets: dir=${result.distDir} tag=${result.tag || "(none)"} renamed=${result.renamed} compressed=${result.compressed} cache=${result.cacheName ?? "(no sw.js)"}\n`,
  );
}
