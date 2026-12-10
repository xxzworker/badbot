#!/usr/bin/env node
// Third-party license audit for everything pibot distributes.
//
//   node scripts/licenses.mjs           regenerate THIRD_PARTY_NOTICES.md
//   node scripts/licenses.mjs --check   fail if the committed file is stale
//
// Either mode fails when a shipped dependency has a copyleft / source-available /
// missing license that is not in ALLOWED below.
//
// The closure is walked from node_modules (Node resolution from each package's
// real path) instead of `pnpm licenses list --prod --json`: pnpm's report has no
// "who pulled this in" chain, and the chain is what makes a failure actionable.
// Run `pnpm install` first.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Packages allowed despite a failing license, keyed by package name.
 * Every entry needs a comment saying why. Keep empty unless the owner agreed.
 * @type {Record<string, string>}
 */
export const ALLOWED = {
  // Chat thumbnails (sharp) load this libvips build as a shared library, which the LGPL allows; agreed 2026-11-22.
  "@img/sharp-libvips-<platform>": "libvips, dynamically linked by sharp",
  // On Windows sharp's own binary package carries libvips too (Apache-2.0 AND LGPL-3.0-or-later).
  "@img/sharp-<platform>": "sharp's binary, with libvips on Windows",
};

/** Workspace packages whose production closure ships in the server image, CLI tarball or desktop app. */
const ROOTS = ["packages/server", "packages/cli", "packages/desktop", "packages/web"];
const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const OUTPUT = join(ROOT_DIR, "THIRD_PARTY_NOTICES.md");

/** License ids we cannot ship without a decision (case-sensitive SPDX ids). */
const BANNED = /^(A|L)?GPL-|^(A|L)?GPL$|^SSPL|^BUSL|^UNLICENSED$/;
/** The platform a native binary package is built for, at the end of its name: sharp-libvips-darwin-arm64. */
const PLATFORM_SUFFIX = /-(?:darwin|linux|linuxmusl|win32|wasm32)(?:-(?:arm64|x64|arm|ia32|ppc64|riscv64|s390x))?$/;
const LICENSE_FILE = /^(licen[cs]e|copying)([-._].*)?$/i;
const NOTICE_FILE = /^notice(\..*)?$/i;

/**
 * Judge an SPDX expression. `OR` passes when any branch passes; `AND` needs all.
 * @param {string | undefined} expression
 * @returns {{ ok: boolean, reason?: string }}
 */
export function judgeLicense(expression) {
  if (expression === undefined || expression.trim() === "") return { ok: false, reason: "no license" };
  const text = expression.trim();
  if (/^SEE LICEN[CS]E IN /i.test(text)) return { ok: false, reason: `custom license (${text})` };
  const tokens = text.replace(/\(/g, " ( ").replace(/\)/g, " ) ").split(/\s+/).filter(Boolean);
  let pos = 0;
  /** @returns {boolean} */
  const atom = () => {
    const token = tokens[pos++];
    if (token === "(") {
      const ok = orExpr();
      pos++; // ")"
      return ok;
    }
    if (tokens[pos] === "WITH") pos += 2; // exceptions only widen a license
    return token !== undefined && !BANNED.test(token);
  };
  /** @returns {boolean} */
  const andExpr = () => {
    let ok = atom();
    while (tokens[pos] === "AND") {
      pos++;
      ok = atom() && ok;
    }
    return ok;
  };
  /** @returns {boolean} */
  const orExpr = () => {
    let ok = andExpr();
    while (tokens[pos] === "OR") {
      pos++;
      ok = andExpr() || ok;
    }
    return ok;
  };
  return orExpr() ? { ok: true } : { ok: false, reason: text };
}

/**
 * Read the license field, including the deprecated `licenses: [{ type }]` form.
 * @param {Record<string, unknown>} pkg
 * @returns {string | undefined}
 */
export function licenseOf(pkg) {
  const field = pkg["license"];
  if (typeof field === "string") return field;
  if (isRecord(field) && typeof field["type"] === "string") return field["type"];
  const list = pkg["licenses"];
  if (Array.isArray(list)) {
    const types = list.map((item) => (isRecord(item) && typeof item["type"] === "string" ? item["type"] : undefined)).filter((t) => t !== undefined);
    if (types.length > 0) return types.length === 1 ? types[0] : `(${types.join(" OR ")})`;
  }
  return undefined;
}

/**
 * Normalise `repository` to a browsable URL.
 * @param {unknown} repository
 * @returns {string | undefined}
 */
export function repositoryUrl(repository) {
  const raw = typeof repository === "string" ? repository : isRecord(repository) && typeof repository["url"] === "string" ? repository["url"] : undefined;
  if (raw === undefined || raw.trim() === "") return undefined;
  let url = raw.trim();
  const shorthand = /^(github|gitlab|bitbucket):(.+)$/.exec(url);
  if (shorthand !== null) url = `https://${shorthand[1]}.${shorthand[1] === "bitbucket" ? "org" : "com"}/${shorthand[2]}`;
  else if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  return url
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git$/, "");
}

/**
 * @param {unknown} author
 * @returns {string | undefined}
 */
export function authorOf(author) {
  const name = typeof author === "string" ? author : isRecord(author) && typeof author["name"] === "string" ? author["name"] : undefined;
  return name?.replace(/\s*[<(].*$/, "").trim() || undefined;
}

/**
 * @typedef {{ name: string, version: string, license: string | undefined, repository: string | undefined,
 *   author: string | undefined, licenseTexts: string[], noticeTexts: string[], chain: string[] }} Dep
 */

/**
 * Walk the production closure of every root (breadth-first, so `chain` is the shortest path).
 * @param {string} rootDir
 * @param {string[]} roots
 * @returns {Dep[]}
 */
export function collect(rootDir, roots) {
  /** @type {Map<string, Dep>} */
  const deps = new Map();
  const seenDirs = new Set();
  /** @type {{ dir: string, chain: string[] }[]} */
  const queue = roots.map((root) => ({ dir: realpathSync(join(rootDir, root)), chain: [root] }));
  while (queue.length > 0) {
    const item = queue.shift();
    if (item === undefined) break;
    if (seenDirs.has(item.dir)) continue;
    seenDirs.add(item.dir);
    const pkg = readJson(join(item.dir, "package.json"));
    const isWorkspace = !item.dir.split(sep).includes("node_modules");
    // A binary built for one platform (os/cpu set) is listed under a neutral name, so the notices come out the
    // same on a developer's machine and on CI.
    const name = "os" in pkg || "cpu" in pkg ? String(pkg["name"]).replace(PLATFORM_SUFFIX, "-<platform>") : String(pkg["name"]);
    const version = String(pkg["version"]);
    if (!isWorkspace) {
      const key = `${name}@${version}`;
      if (!deps.has(key)) {
        deps.set(key, {
          name,
          version,
          license: licenseOf(pkg),
          repository: repositoryUrl(pkg["repository"]),
          author: authorOf(pkg["author"]),
          licenseTexts: readMatching(item.dir, LICENSE_FILE),
          noticeTexts: readMatching(item.dir, NOTICE_FILE),
          chain: item.chain,
        });
      }
    }
    const required = Object.keys(asStringRecord(pkg["dependencies"]));
    const optional = Object.keys(asStringRecord(pkg["optionalDependencies"]));
    for (const dep of [...new Set([...required, ...optional])]) {
      const dir = resolvePackageDir(item.dir, dep);
      if (dir === undefined) {
        // Optional deps for other platforms are simply not installed.
        if (optional.includes(dep)) continue;
        throw new Error(`${item.chain.join(" > ")} needs ${dep}, which is not installed; run pnpm install`);
      }
      queue.push({ dir, chain: [...item.chain, dep] });
    }
  }
  return [...deps.values()].sort((a, b) => (a.name === b.name ? compareVersions(a.version, b.version) : a.name < b.name ? -1 : 1));
}

/**
 * List deps whose license fails `judgeLicense` and are not in `allowed`.
 * @param {Dep[]} deps
 * @param {Record<string, string>} allowed
 */
export function findViolations(deps, allowed) {
  return deps
    .map((dep) => ({ dep, verdict: judgeLicense(dep.license) }))
    .filter(({ dep, verdict }) => !verdict.ok && allowed[dep.name] === undefined)
    .map(({ dep, verdict }) => ({ name: `${dep.name}@${dep.version}`, reason: verdict.reason ?? "", chain: dep.chain.join(" > ") }));
}

/**
 * Render THIRD_PARTY_NOTICES.md. License texts are de-duplicated by exact (normalised) text.
 * @param {Dep[]} deps
 * @returns {string}
 */
export function renderNotices(deps) {
  /** @type {Map<string, number>} */
  const textIds = new Map();
  /** @type {string[]} */
  const texts = [];
  const idOf = (/** @type {string} */ text) => {
    let id = textIds.get(text);
    if (id === undefined) {
      texts.push(text);
      id = texts.length;
      textIds.set(text, id);
    }
    return id;
  };
  const lines = [
    "# Third-party notices",
    "",
    "pibot is licensed under Apache-2.0 (see `LICENSE` and `NOTICE`). The server image, the CLI package and the",
    "desktop app also ship the third-party packages below, under their own licenses. The web bundle includes the",
    "web UI's dependencies. The desktop app additionally ships Electron, whose licenses are bundled next to it",
    "(`LICENSE.electron.txt`, `LICENSES.chromium.html`).",
    "",
    "Generated by `node scripts/licenses.mjs`; do not edit by hand.",
    "",
    `## Packages (${deps.length})`,
    "",
  ];
  for (const dep of deps) {
    const refs = dep.licenseTexts.map((text) => `[L${idOf(text)}](#l${idOf(text)})`);
    lines.push(`### ${dep.name} ${dep.version}`, "");
    lines.push(`- License: ${dep.license ?? "(none declared)"}`);
    lines.push(`- Repository: ${dep.repository ?? "(none declared)"}`);
    if (refs.length > 0) lines.push(`- License text: ${refs.join(", ")}`);
    else lines.push(`- License text: (the package ships no license file)${dep.author !== undefined ? `; author: ${dep.author}` : ""}`);
    for (const notice of dep.noticeTexts) lines.push("", "NOTICE:", "", fence(notice));
    lines.push("");
  }
  lines.push("## License texts", "");
  texts.forEach((text, index) => {
    lines.push(`### L${index + 1}`, "", fence(text), "");
  });
  return lines.join("\n");
}

/** @param {string} text */
function fence(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}text\n${text}\n${ticks}`;
}

/**
 * @param {string} dir
 * @param {RegExp} pattern
 * @returns {string[]}
 */
function readMatching(dir, pattern) {
  return readdirSync(dir)
    .filter((file) => pattern.test(file) && statSync(join(dir, file)).isFile())
    .sort()
    .map((file) => readFileSync(join(dir, file), "utf8").replace(/\r\n?/g, "\n").trim())
    .filter((text) => text !== "");
}

/**
 * Node-style lookup of `name` from `fromDir` upwards; returns the real path.
 * @param {string} fromDir
 * @param {string} name
 */
function resolvePackageDir(fromDir, name) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(dir) === dir) return undefined;
  }
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  return a.localeCompare(b, "en", { numeric: true });
}

/** @param {string} file @returns {Record<string, unknown>} */
function readJson(file) {
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(value)) throw new Error(`${file} is not a JSON object`);
  return value;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function asStringRecord(value) {
  return isRecord(value) ? value : {};
}

function main() {
  const check = process.argv.includes("--check");
  const deps = collect(ROOT_DIR, ROOTS);
  const notices = renderNotices(deps);
  let failed = false;
  const violations = findViolations(deps, ALLOWED);
  if (violations.length > 0) {
    failed = true;
    console.error(`licenses: ${violations.length} package(s) need a decision (add to ALLOWED in scripts/licenses.mjs with a reason):`);
    for (const v of violations) console.error(`  ${v.name}  [${v.reason}]  via ${v.chain}`);
  }
  if (check) {
    const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8") : "";
    if (current !== notices) {
      failed = true;
      console.error(`licenses: ${relative(ROOT_DIR, OUTPUT)} is out of date; run "pnpm run licenses" and commit it`);
    } else {
      console.log(`licenses: ${deps.length} packages, ${relative(ROOT_DIR, OUTPUT)} is up to date`);
    }
  } else {
    writeFileSync(OUTPUT, notices);
    console.log(`licenses: wrote ${relative(ROOT_DIR, OUTPUT)} (${deps.length} packages)`);
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
