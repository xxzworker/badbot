import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const modules = [
  "./dist/runtime/startup.js",
  "./dist/runtime/storage.js",
  "./dist/runtime/assembly.js",
  "./dist/server.js",
  "./dist/channel-runtime.js",
  "./dist/routes-mcp.js",
  "./dist/channels/telegram.js",
  "./dist/channels/feishu.js",
];
const node = process.execPath;
const cwd = fileURLToPath(new URL("..", import.meta.url));

function measure(modulePath) {
  const script = `const start = performance.now(); await import(${JSON.stringify(modulePath)}); console.log(JSON.stringify({rss: process.memoryUsage().rss, ms: performance.now() - start}));`;
  const result = spawnSync(node, ["--input-type=module", "-e", script], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${modulePath}: ${result.stderr}`);
  const line = result.stdout.trim().split("\n").at(-1);
  const parsed = JSON.parse(line);
  return { modulePath, rssMb: parsed.rss / 1024 / 1024, ms: parsed.ms };
}

const rows = modules.map(measure);
console.log(JSON.stringify({ node: process.version, rows }, null, 2));
