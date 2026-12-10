#!/usr/bin/env node
// Checks a finished public export (see export-public.sh): its git metadata names nobody but the export
// author, and its files stay inside the folders scripts/public-manifest.txt declares public.
//
// Usage: node scripts/check-public-export.mjs <export dir> --author "Name <email>"
// Exit: 0 ok, 1 problems (listed), 64 usage error.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** How far an export may grow past the recorded baseline before someone has to look at what was added. */
export const FILE_SLACK = 50;
export const BYTES_SLACK = 0.2;

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function lines(text) {
  return text.split("\n").filter((line) => line !== "");
}

/** Problems with the export's git metadata: anything but one commit by `author`, or any config that names someone. */
export function gitProblems(dir, author) {
  const problems = [];
  const email = /<([^<>]+)>$/u.exec(author)?.[1] ?? "";
  if (!email.endsWith("@users.noreply.github.com") && !email.startsWith("noreply@")) problems.push(`导出作者应使用 noreply 邮箱：${author}`);
  const commits = lines(git(dir, ["rev-list", "--all"]));
  if (commits.length !== 1) problems.push(`应只有 1 个提交，实际 ${commits.length} 个`);
  const idents = new Set(lines(git(dir, ["log", "--all", "--format=%an <%ae>%n%cn <%ce>"])));
  for (const ident of idents) if (ident !== author) problems.push(`提交身份不是导出作者：${ident}`);
  let reflog = "";
  try {
    reflog = git(dir, ["log", "-g", "--all", "--format=%gn <%ge>"]);
  } catch {
    // No reflog at all is fine.
  }
  for (const ident of new Set(lines(reflog))) if (ident !== author) problems.push(`reflog 里有别的身份：${ident}`);
  const remotes = lines(git(dir, ["remote"]));
  if (remotes.length > 0) problems.push(`不应有远程：${remotes.join(", ")}`);
  let localIdentity = "";
  try {
    localIdentity = git(dir, ["config", "--local", "--get-regexp", "^(user|author|committer)\\."]);
  } catch {
    // git config exits 1 when nothing matches.
  }
  if (localIdentity !== "") problems.push(`仓库配置里不应有身份：${localIdentity.replaceAll("\n", "；")}`);
  const refs = lines(git(dir, ["for-each-ref", "--format=%(refname)"]));
  const branches = refs.filter((ref) => ref.startsWith("refs/heads/"));
  const others = refs.filter((ref) => !ref.startsWith("refs/heads/"));
  if (branches.length !== 1 || others.length > 0) problems.push(`只应有一个分支、没有别的引用，实际：${refs.join(", ")}`);
  return problems;
}

/**
 * The manifest lists what may be public: `dir/` covers a folder, `dir/*.ext` the matching files directly in
 * it, anything else is one exact path. `files N` and `bytes N` record the size of the last reviewed export.
 */
export function readManifest(text) {
  const patterns = [];
  let files;
  let bytes;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const size = /^(files|bytes) (\d+)$/u.exec(line);
    if (size !== null) {
      if (size[1] === "files") files = Number(size[2]);
      else bytes = Number(size[2]);
    } else patterns.push(line);
  }
  if (files === undefined || bytes === undefined) throw new Error("public-manifest.txt 缺少 files 或 bytes 基线");
  return { patterns, files, bytes };
}

export function covered(path, pattern) {
  if (pattern.endsWith("/")) return path.startsWith(pattern);
  const star = pattern.indexOf("*");
  if (star < 0) return path === pattern;
  const dir = pattern.slice(0, pattern.lastIndexOf("/", star) + 1);
  if (!path.startsWith(dir) || path.slice(dir.length).includes("/")) return false;
  const [head = "", tail = ""] = pattern.slice(dir.length).split("*");
  const name = path.slice(dir.length);
  return name.startsWith(head) && name.endsWith(tail) && name.length >= head.length + tail.length;
}

/** Problems with what the export contains: paths nobody declared public, or a sudden jump in size. */
export function manifestProblems(paths, totalBytes, manifest) {
  const problems = [];
  const stray = paths.filter((path) => !manifest.patterns.some((pattern) => covered(path, pattern)));
  if (stray.length > 0) {
    problems.push(`有 ${stray.length} 个文件不在 scripts/public-manifest.txt 声明的公开范围里（新目录默认不导出）：`);
    for (const path of stray.slice(0, 30)) problems.push(`  ${path}`);
    if (stray.length > 30) problems.push(`  ……另有 ${stray.length - 30} 个`);
  }
  if (paths.length > manifest.files + FILE_SLACK) {
    problems.push(`文件数 ${paths.length} 比上次确认的 ${manifest.files} 多了 ${paths.length - manifest.files} 个（上限 +${FILE_SLACK}）；确认新增内容都该公开后，更新 public-manifest.txt 里的 files`);
  }
  if (totalBytes > manifest.bytes * (1 + BYTES_SLACK)) {
    problems.push(`总大小 ${totalBytes} 字节比上次确认的 ${manifest.bytes} 大了 ${Math.round((totalBytes / manifest.bytes - 1) * 100)}%（上限 +${BYTES_SLACK * 100}%）；确认后更新 public-manifest.txt 里的 bytes`);
  }
  return problems;
}

export function exportProblems(dir, author) {
  const manifestPath = join(dir, "scripts/public-manifest.txt");
  if (!existsSync(manifestPath)) return ["缺少 scripts/public-manifest.txt"];
  const paths = lines(git(dir, ["ls-files"]));
  const totalBytes = paths.reduce((sum, path) => sum + statSync(join(dir, path)).size, 0);
  return [...gitProblems(dir, author), ...manifestProblems(paths, totalBytes, readManifest(readFileSync(manifestPath, "utf8")))];
}

function main() {
  const [dir, flag, author] = process.argv.slice(2);
  if (dir === undefined || flag !== "--author" || author === undefined || !existsSync(join(dir, ".git"))) {
    process.stderr.write("用法：check-public-export.mjs <导出目录> --author \"Name <email>\"\n");
    process.exit(64);
  }
  const problems = exportProblems(dir, author);
  if (problems.length > 0) {
    process.stderr.write(`导出检查未通过：\n${problems.join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("导出检查：身份和文件清单都通过\n");
}

// Compare real paths: run through a symlink (macOS /tmp is /private/tmp) the two differ and the check would
// silently not run.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main();
