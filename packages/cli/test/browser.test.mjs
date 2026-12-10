import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";

test("a missing browser opener leaves the CLI server running", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "badbot-cli-browser-"));
  mkdirSync(join(dir, "dist"));
  mkdirSync(join(dir, "site"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "site", "index.html"), "test");
  cpSync(new URL("../src/index.ts", import.meta.url), join(dir, "dist", "index.ts"));
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["--experimental-strip-types", join(dir, "dist", "index.ts"), "website", "--port", String(port)], {
    env: { ...process.env, PATH: dir }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  try {
    await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => { throw new Error(`CLI exited before startup: ${stderr}`); }),
    ]);
    const stopped = await Promise.race([exited.then(() => true), setTimeout(150).then(() => false)]);
    assert.equal(stopped, false, stderr);
    assert.match(stderr, /无法自动打开浏览器/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
