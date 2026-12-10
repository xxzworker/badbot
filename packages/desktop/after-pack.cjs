// electron-builder never copies node_modules through extraResources, so the bundled server's
// dependencies are put next to it here, before the installer is built.
const { cpSync, existsSync, readdirSync, rmSync, statSync } = require("node:fs");
const { join } = require("node:path");

function walk(directory) {
  const entries = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    entries.push(entryPath);
    if (entry.isDirectory()) entries.push(...walk(entryPath));
  }
  return entries;
}

function isPiPackage(path) {
  const parts = path.replaceAll("\\", "/").split("/");
  const index = parts.indexOf("@earendil-works");
  return index > 0 && parts[index - 1] === "node_modules" && !parts.slice(index + 2).includes("node_modules");
}

function isLicenseFile(path) {
  return /(^|\/)(license|licence|notice|copying)(?:\.[^/]+)?$/i.test(path.replaceAll("\\", "/"));
}

function nativeMatchesTarget(path, platform, arch) {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const platforms = ["darwin", "win32", "linux"];
  const architectures = ["arm64", "x64", "ia32", "arm"];
  const mentionedPlatform = platforms.find((value) => normalized.includes(`/${value}/`) || normalized.includes(`-${value}`) || normalized.includes(`${value}-`));
  const mentionedArch = architectures.find((value) => normalized.includes(`/${value}/`) || normalized.includes(`-${value}`) || normalized.includes(`${value}-`));
  return (mentionedPlatform === undefined || mentionedPlatform === platform) && (mentionedArch === undefined || mentionedArch === arch);
}

function pruneRuntimeTree(serverDirectory, platform, arch) {
  const nodeModules = join(serverDirectory, "node_modules");
  if (!existsSync(nodeModules)) return;
  let removed = 0;
  // These paths have been checked against the exact published versions' runtime exports.
  // Do not generalize by directory name: some dependencies execute files in src/ or test/.
  const optionalFiles = [
    ["fastify", "5.12.7", ["test", "examples"]],
    ["openai", "7.19.0", ["src"]],
    ["zod", "4.6.7", ["src"]],
  ];
  for (const [name, version, paths] of optionalFiles) {
    const packageDir = join(nodeModules, name);
    const manifest = join(packageDir, "package.json");
    if (!existsSync(manifest) || require(manifest).version !== version) continue;
    for (const path of paths) {
      const target = join(packageDir, path);
      if (!existsSync(target)) continue;
      rmSync(target, { recursive: true, force: true });
      removed += 1;
    }
  }
  const entries = walk(nodeModules).sort((a, b) => b.length - a.length);
  for (const entryPath of entries) {
    if (!existsSync(entryPath)) continue;
    const stats = statSync(entryPath);
    if (stats.isDirectory() && entryPath.endsWith("/.pnpm")) {
      rmSync(entryPath, { recursive: true, force: true });
      removed += 1;
      continue;
    }
    const basename = entryPath.split(/[\\/]/).at(-1) ?? "";
    // Never prune src/ or test/ by name: debug, gaxios, google-auth-library and others run from them.
    if (stats.isDirectory() && basename.startsWith("@types")) {
      rmSync(entryPath, { recursive: true, force: true });
      removed += 1;
      continue;
    }
    if (!stats.isFile()) continue;
    const normalized = entryPath.replaceAll("\\", "/");
    if (/\.(?:map|d\.ts|d\.mts|d\.cts)$/i.test(normalized) || (!isPiPackage(normalized) && normalized.endsWith(".md") && !isLicenseFile(normalized))) {
      rmSync(entryPath, { force: true });
      removed += 1;
      continue;
    }
    if (normalized.endsWith(".node") && platform !== undefined && arch !== undefined && !nativeMatchesTarget(normalized, platform, arch)) {
      rmSync(entryPath, { force: true });
      removed += 1;
    }
  }
  console.log(`Pruned ${removed} runtime entries${platform === undefined || arch === undefined ? "" : ` for ${platform}-${arch}`}.`);
}

function pruneStaging() {
  // Keep every native build in staging; afterPack knows the actual target when cross-building.
  pruneRuntimeTree(join(__dirname, ".desktop-staging/server"));
}

function normalizeArch(arch) {
  if (typeof arch === "string") return arch;
  return new Map([[0, "ia32"], [1, "x64"], [2, "arm"], [3, "arm64"]]).get(arch) ?? process.arch;
}

// The installer must never carry a developer's local data (database, secrets.json, SSH keys).
function checkStaging() {
  const server = join(__dirname, ".desktop-staging/server");
  const leaked = ["data", ".env", "src"].filter((name) => existsSync(join(server, name)));
  if (leaked.length > 0) {
    console.error(`Refusing to package: .desktop-staging/server contains ${leaked.join(", ")}.`);
    process.exit(1);
  }
}

exports.default = async function afterPack(context) {
  const resources =
    context.electronPlatformName === "darwin"
      ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : join(context.appOutDir, "resources");
  cpSync(join(__dirname, ".desktop-staging/server/node_modules"), join(resources, "pibot/server/node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  pruneRuntimeTree(join(resources, "pibot/server"), context.electronPlatformName, normalizeArch(context.arch));
};

if (process.argv.includes("--check-staging")) {
  checkStaging();
}

if (process.argv.includes("--clean-staging")) {
  pruneStaging();
}
