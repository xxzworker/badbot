import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_BASE,
  BRANDING_LOGO_FILES,
  BRANDING_PATH,
  DEFAULT_BRAND_DESCRIPTION,
  DEFAULT_BRAND_NAME,
  MIN_PASSWORD_LENGTH,
  type BrandingInfo,
  type BrandingLogoFile,
  type BrandingLogos,
} from "@pibot/protocol";
import type { BrandConfig } from "./config.js";

const LOGO_MIME: Record<BrandingLogoFile, string> = {
  "icon.svg": "image/svg+xml",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
  "icon-maskable-512.png": "image/png",
  "apple-touch-icon.png": "image/png",
};

const LOGO_FILE_SET = new Set<string>(BRANDING_LOGO_FILES);

const BUILTIN_PUBLIC_DIR = fileURLToPath(new URL("../../web/public", import.meta.url));

export function isBrandingLogoFile(name: string): name is BrandingLogoFile {
  return LOGO_FILE_SET.has(name);
}

export interface ResolvedBrandingLogo {
  file: BrandingLogoFile;
  filePath: string;
  mimeType: string;
  bytes: Buffer;
  hash: string;
  etag: string;
  custom: boolean;
}

export interface BrandingServiceOptions {
  dataDir: string;
  webDir?: string;
  brand?: BrandConfig;
  minPasswordLength?: number;
}

export interface BrandingService {
  info(): BrandingInfo;
  resolveLogo(file: BrandingLogoFile): ResolvedBrandingLogo | undefined;
  manifestJson(): string;
  transformIndexHtml(html: string): string;
  transformServiceWorker(source: string): string;
}

interface CachedLogoEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  bytes: Buffer;
  hash: string;
  etag: string;
  custom: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function createBrandingService(options: BrandingServiceOptions): BrandingService {
  const brand: BrandConfig = options.brand ?? {
    name: DEFAULT_BRAND_NAME,
    shortName: DEFAULT_BRAND_NAME,
    description: DEFAULT_BRAND_DESCRIPTION,
  };
  const minPasswordLength = options.minPasswordLength ?? MIN_PASSWORD_LENGTH;
  const customDir = join(options.dataDir, "branding");
  const cache = new Map<BrandingLogoFile, CachedLogoEntry>();

  function locateLogo(file: BrandingLogoFile): { filePath: string; custom: boolean } | undefined {
    const customPath = join(customDir, file);
    if (existsSync(customPath)) {
      try {
        if (statSync(customPath).isFile()) return { filePath: customPath, custom: true };
      } catch {
        // Fall through to defaults.
      }
    }
    if (options.webDir !== undefined) {
      const webPath = join(options.webDir, file);
      if (existsSync(webPath)) {
        try {
          if (statSync(webPath).isFile()) return { filePath: webPath, custom: false };
        } catch {
          // Fall through.
        }
      }
    }
    const builtinPath = join(BUILTIN_PUBLIC_DIR, file);
    if (existsSync(builtinPath)) {
      try {
        if (statSync(builtinPath).isFile()) return { filePath: builtinPath, custom: false };
      } catch {
        // Missing.
      }
    }
    return undefined;
  }

  function resolveLogo(file: BrandingLogoFile): ResolvedBrandingLogo | undefined {
    const found = locateLogo(file);
    if (found === undefined) {
      cache.delete(file);
      return undefined;
    }
    const stat = statSync(found.filePath);
    const cached = cache.get(file);
    if (
      cached !== undefined &&
      cached.filePath === found.filePath &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return {
        file,
        filePath: cached.filePath,
        mimeType: LOGO_MIME[file],
        bytes: cached.bytes,
        hash: cached.hash,
        etag: cached.etag,
        custom: cached.custom,
      };
    }
    const bytes = readFileSync(found.filePath);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    const etag = `"${hash}"`;
    const entry: CachedLogoEntry = {
      filePath: found.filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      bytes,
      hash,
      etag,
      custom: found.custom,
    };
    cache.set(file, entry);
    return {
      file,
      filePath: entry.filePath,
      mimeType: LOGO_MIME[file],
      bytes: entry.bytes,
      hash: entry.hash,
      etag: entry.etag,
      custom: entry.custom,
    };
  }

  function logoUrl(file: BrandingLogoFile): string {
    const base = `${API_BASE}${BRANDING_PATH}/${file}`;
    const resolved = resolveLogo(file);
    return resolved === undefined ? base : `${base}?v=${resolved.hash}`;
  }

  function logos(): BrandingLogos {
    return {
      svg: logoUrl("icon.svg"),
      icon192: logoUrl("icon-192.png"),
      icon512: logoUrl("icon-512.png"),
      maskable512: logoUrl("icon-maskable-512.png"),
      appleTouchIcon: logoUrl("apple-touch-icon.png"),
    };
  }

  function info(): BrandingInfo {
    return {
      name: brand.name,
      shortName: brand.shortName,
      description: brand.description,
      minPasswordLength,
      logos: logos(),
    };
  }

  function manifestJson(): string {
    const current = info();
    const manifest: Record<string, unknown> = {
      name: current.name,
      short_name: current.shortName,
      ...(current.description !== "" ? { description: current.description } : {}),
      start_url: "/",
      display: "standalone",
      background_color: "#1c1c1c",
      theme_color: "#1c1c1c",
      icons: [
        { src: current.logos.appleTouchIcon, sizes: "180x180", type: "image/png" },
        { src: current.logos.icon192, sizes: "192x192", type: "image/png", purpose: "any" },
        { src: current.logos.icon512, sizes: "512x512", type: "image/png", purpose: "any" },
        { src: current.logos.maskable512, sizes: "512x512", type: "image/png", purpose: "maskable" },
        { src: current.logos.svg, sizes: "any", type: "image/svg+xml", purpose: "any" },
      ],
    };
    return JSON.stringify(manifest, null, 2) + "\n";
  }

  function transformIndexHtml(html: string): string {
    const current = info();
    const metaTag = `<meta name="pibot-branding" content="${escapeHtml(JSON.stringify(current))}" />`;
    let out = html
      .replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(current.name)}</title>`)
      .replaceAll('href="/apple-touch-icon.png"', `href="${escapeHtml(current.logos.appleTouchIcon)}"`)
      .replaceAll('href="/icon.svg"', `href="${escapeHtml(current.logos.svg)}"`);
    if (out.includes("</head>")) {
      out = out.replace("</head>", `    ${metaTag}\n  </head>`);
    } else {
      out = `${out}${metaTag}`;
    }
    return out;
  }

  function transformServiceWorker(source: string): string {
    const current = info();
    return source
      .replace(/const DEFAULT_BRAND_NAME = "[^"]*";/, `const DEFAULT_BRAND_NAME = ${JSON.stringify(current.name)};`)
      .replace(/const DEFAULT_BRAND_ICON = "[^"]*";/, `const DEFAULT_BRAND_ICON = ${JSON.stringify(current.logos.svg)};`);
  }

  return {
    info,
    resolveLogo,
    manifestJson,
    transformIndexHtml,
    transformServiceWorker,
  };
}
