/**
 * The oldest Node pibot runs on: pi (@earendil-works/pi-ai, -agent-core, -coding-agent) and undici 8
 * all require 22.19.0. Distribution packages often ship an older 22.x, which then fails deep inside
 * a dependency instead of saying what is wrong.
 */
export const MIN_NODE_VERSION = "22.19.0";

function parts(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  return [major, minor, patch];
}

/** The message to stop with when `version` is older than MIN_NODE_VERSION, otherwise undefined. */
export function nodeVersionProblem(version: string): string | undefined {
  const have = parts(version);
  const need = parts(MIN_NODE_VERSION);
  for (let index = 0; index < 3; index += 1) {
    const a = have[index] ?? 0;
    const b = need[index] ?? 0;
    if (a > b) return undefined;
    if (a < b) {
      return `BadBot 需要 Node.js ${MIN_NODE_VERSION} 或更新版本，当前是 ${version.replace(/^v/, "")}。请升级 Node.js 后再启动。\n`;
    }
  }
  return undefined;
}

/**
 * node:sqlite still announces itself as an ExperimentalWarning on every start, which reads like something is wrong.
 * Drops that one warning and prints every other one as Node would. The CLI entry does the same for `badbot`.
 */
export function quietSqliteWarning(target: NodeJS.Process = process): void {
  target.removeAllListeners("warning");
  target.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && warning.message.includes("SQLite")) return;
    process.stderr.write(`(node:${process.pid}) ${warning.name}: ${warning.message}\n`);
  });
}
