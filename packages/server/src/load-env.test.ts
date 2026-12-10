import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverDir = fileURLToPath(new URL("..", import.meta.url));

describe("load-env.mjs", () => {
  it("is what start and admin preload, so neither prints Node's '.env not found' line", () => {
    const scripts = (JSON.parse(readFileSync(`${serverDir}package.json`, "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["start"]).toContain("--import ./load-env.mjs");
    expect(scripts["admin"]).toContain("--import ./load-env.mjs");
    expect(scripts["start"]).not.toContain("--env-file");
  });

  it("runs without output whether or not the repo has a .env", () => {
    const run = spawnSync(process.execPath, ["--import", "./load-env.mjs", "-e", ""], { cwd: serverDir, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout + run.stderr).toBe("");
  });
});
