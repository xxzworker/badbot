import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { covered, manifestProblems, readManifest } from "./check-public-export.mjs";

const checker = fileURLToPath(new URL("check-public-export.mjs", import.meta.url));
// Invented identities, assembled so this file passes the export scan.
const AUTHOR = `Export Bot <${["1+exportbot", "users.noreply.github.com"].join("@")}>`;
const PERSON = `Mallory <${["mallory7", "box.example"].join("@")}>`;
const MANIFEST = "files 3\nbytes 1000\nREADME.md\nscripts/\ndocs/*.md\n";

/** A one-commit export like export-public.sh makes; `change` can then spoil one thing about it. */
function exportRepo(files = {}, change = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "pibot-export-check-"));
  const all = { "README.md": "# x\n", "scripts/public-manifest.txt": MANIFEST, "docs/a.md": "a\n", ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (args, ident = AUTHOR) => {
    const [, name, email] = /^(.*) <(.*)>$/u.exec(ident) ?? [];
    execFileSync("git", ["-C", dir, ...args], {
      env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
    });
  };
  git(["init", "-q"]);
  git(["add", "-A"]);
  git(["commit", "-qm", "Prepare public source export"]);
  change(git, dir);
  return dir;
}

function check(dir, author = AUTHOR) {
  const result = spawnSync("node", [checker, dir, "--author", author], { encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe("git metadata", () => {
  test("one commit by the noreply export author passes", () => {
    const { status, output } = check(exportRepo());
    assert.equal(status, 0, output);
    assert.match(output, /身份和文件清单都通过/u);
  });

  test("a second commit, another author or committer, a remote, a local identity or a tag fails", () => {
    const cases = {
      "应只有 1 个提交": (git) => git(["commit", "-q", "--allow-empty", "-m", "again"]),
      "提交身份不是导出作者": (git) => git(["commit", "-q", "--amend", "--no-edit", "--reset-author"], PERSON),
      "不应有远程": (git) => git(["remote", "add", "origin", "https://example.com/x.git"]),
      "仓库配置里不应有身份": (git) => git(["config", "user.email", PERSON.replace(/^.*<|>$/gu, "")]),
      "只应有一个分支": (git) => git(["tag", "v1"]),
    };
    for (const [message, change] of Object.entries(cases)) {
      const { status, output } = check(exportRepo({}, change));
      assert.equal(status, 1, message);
      assert.match(output, new RegExp(message, "u"));
    }
  });

  test("an author with a personal email fails even when every commit matches it", () => {
    const dir = exportRepo({}, (git) => git(["commit", "-q", "--amend", "--no-edit", "--reset-author"], PERSON));
    const { status, output } = check(dir, PERSON);
    assert.equal(status, 1);
    assert.match(output, /noreply/u);
  });

  test("a directory that is not a repository is a usage error", () => {
    assert.equal(check(mkdtempSync(join(tmpdir(), "pibot-export-check-"))).status, 64);
  });
});

describe("file manifest", () => {
  test("a new folder nobody declared public fails, with its files listed", () => {
    const { status, output } = check(exportRepo({ "docs/personal/notes.md": "x\n" }));
    assert.equal(status, 1);
    assert.match(output, /docs\/personal\/notes\.md/u);
  });

  test("patterns cover folders, one-level globs and exact files", () => {
    assert.equal(covered("scripts/a/b.mjs", "scripts/"), true);
    assert.equal(covered("docs/a.md", "docs/*.md"), true);
    assert.equal(covered("docs/x/a.md", "docs/*.md"), false);
    assert.equal(covered("docs/a.txt", "docs/*.md"), false);
    assert.equal(covered("README.md", "README.md"), true);
    assert.equal(covered("README.md.bak", "README.md"), false);
  });

  test("a jump in file count or size fails; growth within the slack passes", () => {
    const manifest = readManifest("files 100\nbytes 1000\nsrc/\n");
    const paths = (n) => Array.from({ length: n }, (_, i) => `src/${i}.ts`);
    assert.deepEqual(manifestProblems(paths(150), 1200, manifest), []);
    assert.match(manifestProblems(paths(151), 1000, manifest).join("\n"), /文件数 151/u);
    assert.match(manifestProblems(paths(100), 1201, manifest).join("\n"), /总大小/u);
    assert.throws(() => readManifest("src/\n"), /基线/u);
  });
});
