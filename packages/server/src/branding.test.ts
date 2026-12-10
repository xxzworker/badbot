import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createBrandingService } from "./branding.js";
import { loadConfig, parseBrandConfig, parseMinPasswordLength } from "./config.js";
import { registerBrandingRoutes } from "./routes-branding.js";
import { registerWebApp } from "./static.js";
import type { HttpDeps } from "./http-deps.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeDirs(): { dataDir: string; webDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pibot-branding-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const webDir = join(root, "web");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>');
  writeFileSync(join(webDir, "icon-192.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
  writeFileSync(join(webDir, "icon-512.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 3, 4]));
  writeFileSync(join(webDir, "icon-maskable-512.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6]));
  writeFileSync(join(webDir, "apple-touch-icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 8]));
  writeFileSync(
    join(webDir, "index.html"),
    '<!doctype html><html><head><link rel="apple-touch-icon" href="/apple-touch-icon.png" /><link rel="icon" href="/icon.svg" /><title>BadBot</title></head><body></body></html>',
  );
  writeFileSync(
    join(webDir, "sw.js"),
    'const CACHE_NAME = "pibot-shell-v4";\nconst DEFAULT_BRAND_NAME = "BadBot";\nconst DEFAULT_BRAND_ICON = "/icon.svg";\n',
  );
  return { dataDir, webDir };
}

describe("brand and password config parsing", () => {
  it("uses BadBot and 10 as defaults when env vars are unset", () => {
    const config = loadConfig({});
    expect(config.brand?.name).toBe("BadBot");
    expect(config.brand?.shortName).toBe("BadBot");
    expect(config.brand?.description.length).toBeGreaterThan(0);
    expect(config.minPasswordLength).toBe(10);
  });

  it("reads BRAND_NAME, BRAND_SHORT_NAME, BRAND_DESCRIPTION and MIN_PASSWORD_LENGTH", () => {
    const brand = parseBrandConfig({
      BRAND_NAME: "hawbot",
      BRAND_DESCRIPTION: "Custom desc",
    });
    expect(brand).toEqual({
      name: "hawbot",
      shortName: "hawbot",
      description: "Custom desc",
    });
    expect(parseBrandConfig({ BRAND_NAME: "HawBot Full", BRAND_SHORT_NAME: "hawbot" }).shortName).toBe("hawbot");
    expect(parseMinPasswordLength("8")).toBe(8);
    expect(() => parseMinPasswordLength("0")).toThrow(/MIN_PASSWORD_LENGTH/);
    expect(() => parseMinPasswordLength("abc")).toThrow(/MIN_PASSWORD_LENGTH/);
  });
});

describe("branding service and HTTP routes", () => {
  it("serves default logos from webDir and overrides with dataDir/branding files with content-hashed URLs", async () => {
    const { dataDir, webDir } = makeDirs();
    const branding = createBrandingService({
      dataDir,
      webDir,
      brand: { name: "hawbot", shortName: "hawbot", description: "My HawBot" },
      minPasswordLength: 8,
    });

    const app = Fastify();
    cleanups.push(() => app.close());
    await app.register(async (api) => {
      registerBrandingRoutes(api, { branding } as unknown as HttpDeps);
    }, { prefix: "/api/v1" });
    await registerWebApp(app, { webDir, branding });

    const beforeInfo = (await app.inject({ method: "GET", url: "/api/v1/branding" })).json();
    expect(beforeInfo.name).toBe("hawbot");
    expect(beforeInfo.shortName).toBe("hawbot");
    expect(beforeInfo.description).toBe("My HawBot");
    expect(beforeInfo.minPasswordLength).toBe(8);
    expect(beforeInfo.logos.svg).toMatch(/^\/api\/v1\/branding\/icon\.svg\?v=[0-9a-f]{12}$/);

    // Override icon.svg in <dataDir>/branding/
    const customDir = join(dataDir, "branding");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="20"/></svg>');

    const afterInfo = (await app.inject({ method: "GET", url: "/api/v1/branding" })).json();
    expect(afterInfo.logos.svg).not.toBe(beforeInfo.logos.svg);

    const iconRes = await app.inject({ method: "GET", url: afterInfo.logos.svg });
    expect(iconRes.statusCode).toBe(200);
    expect(iconRes.headers["content-type"]).toContain("image/svg+xml");
    expect(iconRes.headers["cache-control"]).toContain("immutable");
    expect(iconRes.body).toContain("<rect");

    // Non-overridden icon still falls back to default webDir icon.
    const pngRes = await app.inject({ method: "GET", url: afterInfo.logos.icon192 });
    expect(pngRes.statusCode).toBe(200);
    expect(pngRes.headers["content-type"]).toContain("image/png");

    // Dynamic index.html, manifest.webmanifest and sw.js reflect runtime branding.
    const indexRes = await app.inject({ method: "GET", url: "/" });
    expect(indexRes.statusCode).toBe(200);
    expect(indexRes.body).toContain("<title>hawbot</title>");
    expect(indexRes.body).toContain(`href="${afterInfo.logos.svg}"`);
    expect(indexRes.body).toContain('meta name="pibot-branding"');

    const manifestRes = await app.inject({ method: "GET", url: "/manifest.webmanifest" });
    expect(manifestRes.statusCode).toBe(200);
    const manifest = manifestRes.json();
    expect(manifest.name).toBe("hawbot");
    expect(manifest.short_name).toBe("hawbot");
    expect(manifest.description).toBe("My HawBot");
    expect(manifest.icons.some((i: { src: string }) => i.src === afterInfo.logos.icon192)).toBe(true);

    const swRes = await app.inject({ method: "GET", url: "/sw.js" });
    expect(swRes.statusCode).toBe(200);
    expect(swRes.body).toContain('const DEFAULT_BRAND_NAME = "hawbot";');
    expect(swRes.body).toContain(`const DEFAULT_BRAND_ICON = ${JSON.stringify(afterInfo.logos.svg)};`);
  });
});
