import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = dirname(fileURLToPath(import.meta.url));
const stagingDir = join(desktopDir, "..", ".desktop-staging");
const serverDir = join(stagingDir, "server");
const webDir = join(stagingDir, "web");

rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(serverDir, { recursive: true });
mkdirSync(webDir, { recursive: true });

const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const result = spawnSync(pnpm, ["deploy", "--filter", "@pibot/server", "--prod", "--ignore-scripts", "--config.node-linker=hoisted", ".desktop-staging/server"], {
  cwd: join(desktopDir, ".."),
  stdio: "inherit",
  shell: false,
});
if (result.error !== undefined) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const sourceWeb = join(desktopDir, "..", "..", "web", "dist");
if (!existsSync(sourceWeb)) throw new Error(`web build is missing: ${sourceWeb}`);
cpSync(sourceWeb, webDir, { recursive: true });

const node = process.execPath;
for (const args of [["after-pack.cjs", "--check-staging"], ["after-pack.cjs", "--clean-staging"]]) {
  const check = spawnSync(node, args, { cwd: join(desktopDir, ".."), stdio: "inherit", shell: false });
  if (check.error !== undefined) throw check.error;
  if (check.status !== 0) process.exit(check.status ?? 1);
}
