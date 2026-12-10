import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(root + path, "utf8");

// Public docs call the product BadBot; `pibot` survives only as an identifier (PIBOT_* variables, ~/.pibot,
// pibot.db, @pibot/* packages, service names), which the docs always write inside code spans or blocks.
const PUBLIC_DOCS = [
  "README.md",
  "README.en.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  "scripts/public-AGENTS.md",
  "docs/architecture.md",
  "docs/computer-use.md",
  "docs/configuration.md",
  "docs/deploy.md",
  "docs/desktop.md",
  "docs/extending.md",
  "docs/RELEASING.md",
  "docs/troubleshooting.md",
  "packages/web/README.md",
];

/** Lines that name the product pibot in prose, outside code spans and fenced blocks. */
export function prosePibot(text) {
  const hits = [];
  let fenced = false;
  text.split("\n").forEach((line, index) => {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    const prose = line.split("`").filter((_, i) => i % 2 === 0).join(" ");
    if (/(?<![\w/.@$-])pibot(?![\w/.@:-])/iu.test(prose)) hits.push(`${index + 1}: ${line.trim()}`);
  });
  return hits;
}

test("prosePibot ignores identifiers in code and flags the product name in prose", () => {
  assert.deepEqual(prosePibot("Set `PIBOT_PORT` and run `pibot`.\n```sh\nsystemctl restart pibot\n```"), []);
  assert.deepEqual(prosePibot("数据在 `~/.pibot`，@pibot/web 是前端"), []);
  assert.deepEqual(prosePibot("ok\n重启 pibot 即可"), ["2: 重启 pibot 即可"]);
});

for (const path of PUBLIC_DOCS) {
  test(`${path} calls the product BadBot`, () => {
    assert.deepEqual(prosePibot(read(path)), []);
  });
}

// The bundled skills and helper roles are read by the model, which repeats their wording to the user.
test("bundled skills and helper roles call the product BadBot", () => {
  const files = [
    ...readdirSync(root + "packages/core/skills").map((name) => `packages/core/skills/${name}/SKILL.md`),
    ...readdirSync(root + "packages/core/subagent-roles").map((name) => `packages/core/subagent-roles/${name}`),
  ];
  assert.deepEqual(files.flatMap((path) => prosePibot(read(path)).map((hit) => `${path}:${hit}`)), []);
});

test("the web app installs as BadBot", () => {
  const manifest = JSON.parse(read("packages/web/public/manifest.webmanifest"));
  assert.equal(manifest.short_name, "BadBot");
  assert.match(read("packages/web/index.html"), /<title>BadBot<\/title>/u);
});

test("contributor docs and the website state the Node.js floor from package.json", () => {
  const floor = JSON.parse(read("package.json")).engines.node.replace(/^>=/u, "");
  assert.ok(read("CONTRIBUTING.md").includes(`\`>=${floor}\``), `CONTRIBUTING.md should say >=${floor}`);
  const [major, minor] = floor.split(".");
  assert.ok(read("README.md").includes(`Node.js ${major}.${minor}+`), `README.md should say Node.js ${major}.${minor}+`);
  const site = "packages/website/src/App.tsx";
  assert.ok(read(site).includes(`Node.js ${major}.${minor}+`), `${site} should say Node.js ${major}.${minor}+`);
});

test("README names the data directory a source install really uses", () => {
  // `pnpm start` runs in packages/server, so the server's relative default lands there.
  assert.match(read("packages/server/src/config.ts"), /DEFAULT_DATA_DIR = "\.\/data"/u);
  assert.match(JSON.parse(read("package.json")).scripts.start, /--filter @pibot\/server start/u);
  assert.ok(read("README.md").includes("数据目录默认是 `packages/server/data`"));
});

function sourceText(dir) {
  return readdirSync(root + dir, { withFileTypes: true })
    .map((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return sourceText(path);
      return /\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? read(path) : "";
    })
    .join("\n");
}

test("troubleshooting quotes only messages BadBot really prints", () => {
  const source = readdirSync(root + "packages")
    .filter((name) => existsSync(`${root}packages/${name}/src`))
    .map((name) => sourceText(`packages/${name}/src`))
    .join("\n");
  const symptoms = read("docs/troubleshooting.md")
    .split("\n")
    .filter((line) => line.includes("**现象：**"))
    .map((line) => line.split("**原因")[0]);
  const missing = [];
  for (const symptom of symptoms) {
    for (const [, quoted] of symptom.matchAll(/“([^”]+)”/gu)) {
      // "…" and the migration numbers N / M stand for values filled in at run time.
      for (const piece of quoted.replaceAll("`", "").split(/…|\b[NM]\b/u)) {
        if (piece.trim().length > 1 && !source.includes(piece.trim())) missing.push(piece.trim());
      }
    }
  }
  assert.ok(symptoms.length > 15);
  assert.deepEqual(missing, []);
});

test("README's offline demo keywords are ones the demo model answers", () => {
  const script = read("packages/core/src/fake-script.ts");
  const line = read("README.md").split("\n").find((text) => text.includes("离线演示模型不联网"));
  assert.ok(line !== undefined);
  const keywords = [...line.matchAll(/「([^」]+)」/gu)].map(([, word]) => word);
  assert.ok(keywords.length >= 5);
  for (const word of keywords) assert.ok(script.includes(`"${word}"`) || script.includes(word + "|"), `fake-script.ts has no "${word}"`);
});

// Every Markdown file a GitHub visitor can open from the README, plus the docs it links to.
const LINKED_DOCS = [
  ...PUBLIC_DOCS.filter((path) => path !== "scripts/public-AGENTS.md"),
  "CODE_OF_CONDUCT.md",
  "docs/ui-design.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
];

const excluded = read("scripts/public-exclude.txt")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"));

/** Whether the public export drops this repo path (see scripts/export-public.sh). */
function isExcluded(path) {
  // The exporter re-adds the README screenshots and swaps in scripts/public-AGENTS.md as AGENTS.md.
  if (path.startsWith("docs/screenshots/readme/") || path === "AGENTS.md") return false;
  return excluded.some((pattern) =>
    pattern.endsWith("/*") ? path.startsWith(pattern.slice(0, -1)) : pattern.endsWith("/") ? path.startsWith(pattern) : path === pattern,
  );
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
export function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/gu, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/gu, "-");
}

function anchors(text) {
  const seen = new Map();
  const result = new Set();
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    const match = fenced ? null : /^#{1,6}\s+(.+?)\s*#*$/u.exec(line);
    if (match === null) continue;
    const base = slug(match[1].replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1"));
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    result.add(count === 0 ? base : `${base}-${count}`);
  }
  return result;
}

/** Relative link targets in Markdown links and HTML src/srcset/href attributes, outside code. */
export function relativeLinks(text) {
  const prose = text.replace(/```[\s\S]*?```/gu, "").replace(/`[^`\n]*`/gu, "");
  const targets = [
    ...[...prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)].map((match) => match[1]),
    ...[...prose.matchAll(/\b(?:src|srcset|href)="([^"]+)"/gu)].map((match) => match[1]),
  ];
  return targets.filter((target) => !/^(?:[a-z]+:|\/\/)/iu.test(target));
}

test("slug and relativeLinks follow GitHub's rules", () => {
  assert.equal(slug("下载 App"), "下载-app");
  assert.equal(slug("10. 版本号、CHANGELOG 和 tag"), "10-版本号changelog-和-tag");
  assert.deepEqual(relativeLinks('[a](docs/x.md#y) [b](https://e.com) `[c](no.md)` <img src="i.png" />'), ["docs/x.md#y", "i.png"]);
});

for (const path of LINKED_DOCS) {
  test(`${path} links only to files and headings that ship in the public repo`, () => {
    const text = read(path);
    const base = new URL(path, new URL(`file://${root}`));
    const broken = [];
    for (const target of relativeLinks(text)) {
      const [file, anchor] = target.split("#");
      const resolved = file === "" ? path : decodeURIComponent(new URL(file, base).pathname).slice(root.length);
      if (file !== "" && (!existsSync(root + resolved) || isExcluded(resolved))) {
        broken.push(target);
        continue;
      }
      if (anchor !== undefined && resolved.endsWith(".md") && !anchors(read(resolved)).has(decodeURIComponent(anchor))) broken.push(target);
    }
    assert.deepEqual(broken, []);
  });
}
