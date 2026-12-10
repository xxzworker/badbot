import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPostbuildAssets, taggedAssetName } from "./postbuild-assets.mjs";

function makeDistFixture() {
  const dir = mkdtempSync(join(tmpdir(), "pibot-postbuild-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  const bigJs = `import "./chunk-def456.js";\n` + "console.log('hello');\n".repeat(120);
  const chunkJs = "export const value = 42;\n".repeat(120);
  const styleCss = "body { color: #111; }\n".repeat(120);
  writeFileSync(join(dir, "assets", "index-abc123.js"), bigJs);
  writeFileSync(join(dir, "assets", "chunk-def456.js"), chunkJs);
  writeFileSync(join(dir, "assets", "index-abc123.css"), styleCss);
  writeFileSync(
    join(dir, "index.html"),
    '<!doctype html><head><link rel="stylesheet" href="/assets/index-abc123.css"><script type="module" src="/assets/index-abc123.js"></script></head>',
  );
  writeFileSync(join(dir, "sw.js"), 'const CACHE_NAME = "pibot-shell-v4";\n');
  return dir;
}

test("taggedAssetName is idempotent across repeated and changing tags", () => {
  assert.equal(taggedAssetName("index-abc.js", "h1"), "index-abc--tag-h1.js");
  assert.equal(taggedAssetName("index-abc--tag-h1.js", "h1"), "index-abc--tag-h1.js");
  assert.equal(taggedAssetName("index-abc--tag-h1.js", "h2"), "index-abc--tag-h2.js");
  assert.equal(taggedAssetName("index-abc--tag-h1.js", ""), "index-abc.js");
});

test("runPostbuildAssets tags assets, updates references, precompresses, stamps sw.js, and is idempotent", () => {
  const dir = makeDistFixture();
  try {
    const first = runPostbuildAssets({ distDir: dir, tag: "h1" });
    assert.equal(first.renamed, 3);
    assert.equal(first.compressed, 3);
    assert.match(first.cacheName, /^pibot-shell-[0-9a-f]{12}$/);

    const filesAfterFirst = readdirSync(join(dir, "assets")).sort();
    assert.ok(filesAfterFirst.includes("index-abc123--tag-h1.js"));
    assert.ok(filesAfterFirst.includes("index-abc123--tag-h1.js.br"));
    assert.ok(filesAfterFirst.includes("index-abc123--tag-h1.js.gz"));
    assert.ok(!filesAfterFirst.includes("index-abc123.js"));

    const html = readFileSync(join(dir, "index.html"), "utf8");
    assert.ok(html.includes("/assets/index-abc123--tag-h1.js"));
    assert.ok(html.includes("/assets/index-abc123--tag-h1.css"));

    const entryJs = readFileSync(join(dir, "assets", "index-abc123--tag-h1.js"), "utf8");
    assert.ok(entryJs.includes("./chunk-def456--tag-h1.js"));

    const swFirst = readFileSync(join(dir, "sw.js"), "utf8");
    assert.ok(swFirst.includes(`const CACHE_NAME = "${first.cacheName}";`));

    // Running a second time with the same tag must be a complete no-op on filenames and cache name.
    const second = runPostbuildAssets({ distDir: dir, tag: "h1" });
    assert.equal(second.renamed, 0);
    assert.equal(second.cacheName, first.cacheName);
    assert.deepEqual(readdirSync(join(dir, "assets")).sort(), filesAfterFirst);
    assert.equal(readFileSync(join(dir, "sw.js"), "utf8"), swFirst);

    // Changing tag replaces --tag-h1 with --tag-h2 instead of stacking.
    const third = runPostbuildAssets({ distDir: dir, tag: "h2" });
    assert.equal(third.renamed, 3);
    assert.notEqual(third.cacheName, first.cacheName);
    assert.ok(existsSync(join(dir, "assets", "index-abc123--tag-h2.js")));
    assert.ok(!existsSync(join(dir, "assets", "index-abc123--tag-h1.js")));
    assert.ok(!existsSync(join(dir, "assets", "index-abc123--tag-h1.js.br")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
