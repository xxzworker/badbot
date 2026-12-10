// Builds the npm tarball behind `npx badbot`. The workspace packages ride inside it as bundled
// dependencies; their third-party runtime dependencies become ordinary dependencies npm installs.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const readManifest = (dir) => JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));

function isGeneratedTestFile(path) {
  return /(?:^|[\\/])[^\\/]+\.(?:test|smoke)\.[^\\/]+$/u.test(path);
}

function isAppleMetadata(path) {
  return basename(path).startsWith("._") || basename(path) === ".DS_Store";
}

/** Copy a runtime tree while excluding compiled tests and filesystem metadata. */
function copyRuntimeTree(source, target) {
  const entries = readdirSync(source, { withFileTypes: true });
  mkdirSync(target, { recursive: true });
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (isAppleMetadata(from) || isGeneratedTestFile(from)) continue;
    if (entry.isDirectory()) copyRuntimeTree(from, to);
    else if (entry.isFile()) cpSync(from, to);
  }
}

/** Workspace packages and the files each one needs at runtime. */
const bundled = {
  "@pibot/protocol": { dir: "packages/protocol", files: ["dist"] },
  "@pibot/core": { dir: "packages/core", files: ["dist", "skills", "subagent-roles"] },
  "@pibot/server": { dir: "packages/server", files: ["dist"] },
};

const stageRoot = mkdtempSync(join(tmpdir(), "badbot-"));
const stage = join(stageRoot, "package");
const dependencies = {};
try {
  for (const [name, { dir, files }] of Object.entries(bundled)) {
    const target = join(stage, "node_modules", name);
    for (const file of files) copyRuntimeTree(join(root, dir, file), join(target, file));
    const { dependencies: own = {}, devDependencies: _dev, scripts: _scripts, ...manifest } = readManifest(dir);
    for (const [dep, range] of Object.entries(own)) {
      if (dep in bundled) continue;
      if (dependencies[dep] !== undefined && dependencies[dep] !== range) {
        throw new Error(`${dep} is pinned differently across packages: ${dependencies[dep]} vs ${range}`);
      }
      dependencies[dep] = range;
    }
    // Their dependencies are hoisted to the CLI package, where Node finds them walking up.
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "package.json"), JSON.stringify({ ...manifest, private: false }, null, 2) + "\n");
  }

  copyRuntimeTree(join(root, "packages/cli/dist"), join(stage, "dist"));
  copyRuntimeTree(join(root, "packages/web/dist"), join(stage, "web/dist"));
  copyRuntimeTree(join(root, "packages/website/dist"), join(stage, "site"));
  for (const file of ["README.md", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) cpSync(join(root, file), join(stage, file));

  const { devDependencies: _dev, scripts: _scripts, ...cli } = readManifest("packages/cli");
  cli.dependencies = dependencies;
  cli.bundleDependencies = Object.keys(bundled);
  writeFileSync(join(stage, "package.json"), JSON.stringify(cli, null, 2) + "\n");

  const output = join(root, `${cli.name}-${cli.version}.tgz`);
  execFileSync("tar", ["-czf", output, "-C", dirname(stage), "package"], {
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  console.log(output);
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
