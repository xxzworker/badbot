import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { authorOf, collect, findViolations, judgeLicense, licenseOf, renderNotices, repositoryUrl } from "./licenses.mjs";

test("judgeLicense accepts permissive licenses and expressions", () => {
  for (const ok of ["MIT", "Apache-2.0", "ISC", "BSD-3-Clause", "MPL-2.0", "(MPL-2.0 OR Apache-2.0)", "(MIT AND Zlib)", "MIT OR GPL-3.0-only", "Apache-2.0 WITH LLVM-exception"]) {
    assert.equal(judgeLicense(ok).ok, true, ok);
  }
});

test("judgeLicense rejects copyleft, source-available and missing licenses", () => {
  for (const bad of ["GPL-3.0", "GPL-2.0-or-later", "AGPL-3.0-only", "LGPL-2.1", "LGPL-3.0-or-later", "SSPL-1.0", "BUSL-1.1", "UNLICENSED", "(MIT AND GPL-3.0)", "SEE LICENSE IN LICENSE.txt", "", undefined]) {
    assert.equal(judgeLicense(bad).ok, false, String(bad));
  }
});

test("licenseOf reads string, object and legacy array forms", () => {
  assert.equal(licenseOf({ license: "MIT" }), "MIT");
  assert.equal(licenseOf({ license: { type: "ISC" } }), "ISC");
  assert.equal(licenseOf({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] }), "(MIT OR Apache-2.0)");
  assert.equal(licenseOf({}), undefined);
});

test("repositoryUrl and authorOf normalise common shapes", () => {
  assert.equal(repositoryUrl({ url: "git+https://github.com/a/b.git" }), "https://github.com/a/b");
  assert.equal(repositoryUrl("github:a/b"), "https://github.com/a/b");
  assert.equal(repositoryUrl("a/b"), "https://github.com/a/b");
  assert.equal(repositoryUrl("git://github.com/a/b.git"), "https://github.com/a/b");
  assert.equal(repositoryUrl(undefined), undefined);
  assert.equal(authorOf("Jane Doe <j@example.com> (https://x)"), "Jane Doe");
  assert.equal(authorOf({ name: "Team" }), "Team");
});

/** Build a tiny node_modules tree: app -> a -> b (GPL). */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "licenses-test-"));
  const pkg = (dir, json, license) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(json));
    if (license !== undefined) writeFileSync(join(dir, "LICENSE"), license);
  };
  pkg(join(root, "packages/app"), { name: "app", version: "1.0.0", dependencies: { a: "1" }, devDependencies: { dev: "1" } });
  pkg(join(root, "packages/app/node_modules/a"), { name: "a", version: "1.0.0", license: "MIT", dependencies: { b: "1" } }, "MIT text");
  pkg(join(root, "packages/app/node_modules/b"), { name: "b", version: "2.0.0", license: "GPL-3.0" }, "MIT text");
  pkg(join(root, "packages/app/node_modules/dev"), { name: "dev", version: "1.0.0", license: "GPL-3.0" });
  return root;
}

test("collect follows production deps only and records the chain", () => {
  const deps = collect(fixture(), ["packages/app"]);
  assert.deepEqual(deps.map((d) => d.name), ["a", "b"]);
  assert.equal(deps[1].chain.join(" > "), "packages/app > a > b");
});

test("collect lists a platform's binary under a neutral name", () => {
  const root = fixture();
  const dir = join(root, "packages/app/node_modules/a/node_modules/a-linux-x64");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a-linux-x64", version: "1.0.0", license: "MIT", os: ["linux"], cpu: ["x64"] }));
  writeFileSync(join(root, "packages/app/node_modules/a/package.json"), JSON.stringify({ name: "a", version: "1.0.0", license: "MIT", dependencies: { b: "1" }, optionalDependencies: { "a-linux-x64": "1", "a-darwin-arm64": "1" } }));
  assert.deepEqual(collect(root, ["packages/app"]).map((d) => d.name), ["a", "a-<platform>", "b"]);
});

test("findViolations lists offenders with their chain and honours ALLOWED", () => {
  const deps = collect(fixture(), ["packages/app"]);
  const found = findViolations(deps, {});
  assert.equal(found.length, 1);
  assert.equal(found[0].name, "b@2.0.0");
  assert.equal(found[0].chain, "packages/app > a > b");
  assert.deepEqual(findViolations(deps, { b: "owner approved" }), []);
});

test("renderNotices prints identical license text once, sorted by name", () => {
  const out = renderNotices(collect(fixture(), ["packages/app"]));
  assert.ok(out.indexOf("### a 1.0.0") < out.indexOf("### b 2.0.0"));
  assert.equal(out.split("MIT text").length - 1, 1);
});
