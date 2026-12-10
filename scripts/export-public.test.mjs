import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const exporter = join(root, "scripts/export-public.sh");
// The export reads the private history and internal word list; the public repository is itself an
// export and has neither, so there is nothing to export from it.
const privateRepo = existsSync(join(root, "scripts/public-scan-private.txt"));

test("public export is clean, reproducible, and uses the public contributor guide", { skip: !privateRepo && "public repository: nothing to export" }, () => {
  const target = mkdtempSync(join(tmpdir(), "pibot-public-export-test-"));
  const output = execFileSync("bash", [exporter, target], { cwd: root, encoding: "utf8" });
  assert.match(output, /扫描命中：0 条/u);
  assert.equal(existsSync(join(target, "AGENTS.md")), true);
  assert.equal(existsSync(join(target, "scripts/public-AGENTS.md")), true);
  assert.equal(existsSync(join(target, "docs/archive")), false);
  assert.equal(existsSync(join(target, "docs/research")), false);
  assert.equal(existsSync(join(target, "docs/internal")), false);
  assert.equal(existsSync(join(target, "docs/tasks")), false);
  assert.equal(existsSync(join(target, ".git/objects")), true);
  assert.equal(readFileSync(join(target, "AGENTS.md"), "utf8"), readFileSync(join(root, "scripts/public-AGENTS.md"), "utf8"));
  assert.equal(readdirSync(join(target, ".git"), { withFileTypes: true }).some((entry) => entry.name === "config"), true);
  assert.doesNotMatch(readFileSync(join(target, ".git/config"), "utf8"), /\[remote /u);
  assert.match(output, /导出检查：身份和文件清单都通过/u);
  const git = (...args) => execFileSync("git", ["-C", target, ...args], { encoding: "utf8" }).trim();
  assert.equal(git("rev-list", "--all", "--count"), "1");
  assert.equal(git("log", "--format=%ae %ce"), "279163473+xxzcode@users.noreply.github.com 279163473+xxzcode@users.noreply.github.com");
  // Internal-only files never ship.
  assert.equal(existsSync(join(target, "scripts/public-scan-private.txt")), false);
  assert.equal(existsSync(join(target, "packages/web/scripts/capture.cjs")), false);
});
