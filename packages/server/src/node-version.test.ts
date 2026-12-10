import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIN_NODE_VERSION, nodeVersionProblem } from "./node-version.js";

describe("node version floor", () => {
  it("is what pi and undici 8 require", () => {
    expect(MIN_NODE_VERSION).toBe("22.19.0");
  });

  it("accepts the floor and anything newer", () => {
    for (const version of ["22.19.0", "22.23.4", "v22.20.1", "24.1.0", "25.0.0"]) {
      expect(nodeVersionProblem(version), version).toBeUndefined();
    }
  });

  it("names the version it needs for an older Node", () => {
    for (const version of ["22.18.9", "22.12.0", "22.5.0", "20.19.0", "v18.20.4"]) {
      expect(nodeVersionProblem(version), version).toContain("22.19.0");
    }
    expect(nodeVersionProblem("22.12.0")).toContain("当前是 22.12.0");
  });

  it("lets the running Node through", () => {
    expect(nodeVersionProblem(process.versions.node)).toBeUndefined();
  });
});

describe("startup warnings", () => {
  it("hides the node:sqlite ExperimentalWarning and keeps every other warning", () => {
    const module = fileURLToPath(new URL("./node-version.ts", import.meta.url));
    const script = [
      `const { quietSqliteWarning } = await import(${JSON.stringify(module)});`,
      "quietSqliteWarning();",
      "await import('node:sqlite');",
      "process.emitWarning('keep me', 'DeprecationWarning');",
    ].join("\n");
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("SQLite");
    expect(result.stderr).toContain("DeprecationWarning: keep me");
  });
});
