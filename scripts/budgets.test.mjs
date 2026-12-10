import assert from "node:assert/strict";
import { test } from "node:test";
import { entryAssets, evaluate, gzipBytes, median } from "./budgets.mjs";

test("entryAssets picks script, modulepreload and stylesheet, ignoring other links", () => {
  const html = `<link rel="manifest" href="/manifest.webmanifest" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <script>inline()</script>
    <script type="module" crossorigin src="/assets/index-a.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/vendor-b.js">
    <link rel="stylesheet" crossorigin href="/assets/index-c.css">
    <link rel="stylesheet" href="https://fonts.example/x.css">
    <link rel="modulepreload" href="/assets/vendor-b.js">`;
  assert.deepEqual(entryAssets(html), ["assets/index-a.js", "assets/vendor-b.js", "assets/index-c.css"]);
});

test("gzipBytes counts compressed size", () => {
  const text = Buffer.from("a".repeat(10_000));
  assert.ok(gzipBytes(text) < 100);
  assert.ok(gzipBytes(text) > 0);
});

test("median handles odd, even and unsorted input", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
});

test("evaluate flags values over the limit and missing measurements", () => {
  const results = evaluate({ a: 10, b: 11, c: 5 }, { a: 10, b: 10, d: 1 });
  assert.deepEqual(results.map((r) => [r.key, r.ok]), [["a", true], ["b", false], ["d", false]]);
});
