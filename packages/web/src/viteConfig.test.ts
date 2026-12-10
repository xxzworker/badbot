import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Plugin } from "vitest/config";
import config from "../vite.config";

describe("vite dev server", () => {
  it("listens on loopback only, since its proxy makes every request look local to the server", () => {
    expect(config.server?.host).toBe("127.0.0.1");
  });
});

describe("dev fixtures in a production build", () => {
  it("are off unless the build is made with PIBOT_DEV_SCENARIOS=1", () => {
    // The test run itself does not set the flag, so this is what a plain `pnpm build` sees.
    expect(process.env.PIBOT_DEV_SCENARIOS).toBeUndefined();
    expect(config.define?.__PIBOT_DEV_SCENARIOS__).toBe("false");
  });

  it("are only reachable behind the build-time flags, so the bundler drops them", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
    const gate = "(import.meta.env.DEV || __PIBOT_DEV_SCENARIOS__)";
    const app = read("./App.tsx");
    // The dynamic import sits behind the flags inline, not behind a variable the bundler may not fold.
    expect(app).toContain(`if (${gate} && scenarioParam) {\n      import("./dev/scenarios.js")`);
    expect(app.match(/import\("\.\/dev\/scenarios\.js"\)/g)).toHaveLength(1);
    // The early socket is skipped for ?scenario= only where the fixtures exist.
    expect(read("./main.tsx")).toContain(`${gate} && new URLSearchParams(window.location.search).has("scenario")`);
  });
});

function findPlugin(name: string): Plugin | undefined {
  return (config.plugins ?? []).flat().find((item): item is Plugin => typeof item === "object" && item !== null && "name" in item && item.name === name);
}

describe("service worker stamp", () => {
  it("names the shell cache after the build's files", () => {
    const plugin = findPlugin("pibot-sw-version");
    const writeBundle = plugin?.writeBundle as unknown as (options: { dir: string }, bundle: Record<string, unknown>) => void;
    const dir = mkdtempSync(join(tmpdir(), "pibot-sw-"));
    const stamp = (files: string[]): string => {
      writeFileSync(join(dir, "sw.js"), 'const CACHE_NAME = "pibot-shell-v4";\n');
      writeBundle({ dir }, Object.fromEntries(files.map((file) => [file, {}])));
      return readFileSync(join(dir, "sw.js"), "utf8");
    };
    try {
      const first = stamp(["index.html", "assets/app-1.js"]);
      expect(first).toMatch(/^const CACHE_NAME = "pibot-shell-[0-9a-f]{12}";$/m);
      expect(stamp(["index.html", "assets/app-2.js"])).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("noVNC stubs", () => {
  it("replace only noVNC's own deflator and handshake imports", () => {
    const plugin = findPlugin("pibot-novnc-stubs");
    const resolveId = plugin?.resolveId as unknown as (source: string, importer?: string) => string | null;
    const rfb = "/app/node_modules/@novnc/novnc/core/rfb.js";
    expect(resolveId("./deflator.js", rfb)).toMatch(/\/src\/utils\/novncDeflatorStub\.ts$/);
    expect(resolveId("./ra2.js", rfb)).toMatch(/\/src\/utils\/novncAuthStub\.ts$/);
    expect(resolveId("./crypto/crypto.js", rfb)).toMatch(/\/src\/utils\/novncCryptoStub\.ts$/);
    expect(resolveId("./deflator.js", "/app/packages/web/src/foo.ts")).toBeNull();
    expect(resolveId("./inflator.js", rfb)).toBeNull();
  });
});
