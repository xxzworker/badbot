import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vitest/config";
import react from "@vitejs/plugin-react";

// The dev server (packages/server/dev.env), not the one in daily use on :8787.
const apiTarget = process.env.PIBOT_API_TARGET || "http://127.0.0.1:8788";
const wsTarget = process.env.PIBOT_WS_TARGET || "ws://127.0.0.1:8788";

const novncStub = (file: string): string => fileURLToPath(new URL(`./src/utils/${file}`, import.meta.url));

/**
 * noVNC modules pibot never runs, swapped for stubs that throw:
 * - deflator.js deflates only clipboard text it sends (RFB.clipboardPasteFrom), which pibot never calls.
 *   Remove its entry before wiring up remote clipboard paste on BrowserScreenPage.
 * - ra2.js and crypto/crypto.js answer a password or key handshake. pibot's noVNC only talks to its
 *   own x11vnc, started with -nopw (server/src/browser-display.ts), so the handshake is always none.
 * - decoders/h264.js decodes H.264 rectangles, an encoding x11vnc (libvncserver) does not offer.
 */
const NOVNC_STUBS: Record<string, string> = {
  "./deflator.js": novncStub("novncDeflatorStub.ts"),
  "./ra2.js": novncStub("novncAuthStub.ts"),
  "./crypto/crypto.js": novncStub("novncCryptoStub.ts"),
  "./decoders/h264.js": novncStub("novncH264Stub.ts"),
};

function stubUnusedNoVnc(): Plugin {
  return {
    name: "pibot-novnc-stubs",
    enforce: "pre",
    resolveId(source, importer) {
      return importer?.includes("/@novnc/novnc/core/") ? (NOVNC_STUBS[source] ?? null) : null;
    },
  };
}

/**
 * Writes .br and .gz next to each script, stylesheet and SVG so the server sends the smallest one
 * the browser accepts without compressing per request (packages/server/src/static.ts). Runs on the
 * written files: chunk code is still being rewritten (preload lists) during generateBundle.
 */
function precompress(): Plugin {
  return {
    name: "pibot-precompress",
    apply: "build",
    writeBundle(options, bundle) {
      const outDir = options.dir ?? "dist";
      for (const fileName of Object.keys(bundle)) {
        if (!/\.(js|css|svg)$/.test(fileName)) continue;
        const file = join(outDir, fileName);
        const bytes = readFileSync(file);
        if (bytes.length < 1024) continue;
        writeFileSync(`${file}.br`, brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
        writeFileSync(`${file}.gz`, gzipSync(bytes, { level: 9 }));
      }
    },
  };
}

/** A new build changes sw.js, so the browser installs it and activate drops the previous build's assets. */
function stampServiceWorker(): Plugin {
  return {
    name: "pibot-sw-version",
    apply: "build",
    writeBundle(options, bundle) {
      const file = join(options.dir ?? "dist", "sw.js");
      const version = createHash("sha256").update(Object.keys(bundle).sort().join("\n")).digest("hex").slice(0, 12);
      const source = readFileSync(file, "utf8");
      const stamped = source.replace(
        /const CACHE_NAME = "pibot-shell-[^"]*";/,
        `const CACHE_NAME = "pibot-shell-${version}";`,
      );
      if (stamped === source) throw new Error("sw.js: CACHE_NAME not found");
      writeFileSync(file, stamped);
    },
  };
}

export default defineConfig({
  plugins: [react(), stubUnusedNoVnc(), precompress(), stampServiceWorker()],
  define: {
    // Builds the dev fixtures (?scenario=, src/dev/scenarios.ts) into a production build. Only the
    // e2e build turns it on (`PIBOT_DEV_SCENARIOS=1 pnpm build`, see the root e2e script); the dev
    // server has them through import.meta.env.DEV regardless.
    __PIBOT_DEV_SCENARIOS__: JSON.stringify(process.env.PIBOT_DEV_SCENARIOS === "1"),
  },
  resolve: {
    // Read the protocol from source. Every package's typecheck/test/dev script re-runs tsc on the
    // protocol, which rewrites dist/ even when nothing changed, and Vite answered each rewrite with
    // a full page reload of every open tab.
    alias: [{ find: /^@pibot\/protocol$/, replacement: fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)) }],
  },
  build: {
    rollupOptions: {
      output: {
        // Libraries change far less often than the app: a deploy re-downloads only the app chunk.
        manualChunks(id) {
          if (id.includes("/node_modules/katex/")) return "katex";
          if (id.includes("/node_modules/prismjs/")) return "prismjs";
          // The markdown parser and its sanitizer load after the first screen (markdown.ts preloadMarkdown).
          if (id.includes("/node_modules/marked/") || id.includes("/node_modules/dompurify/")) return "markdown";
          // Only the browser screen page loads it.
          if (id.includes("/node_modules/@novnc/")) return "novnc";
          // Only an open Telegram pairing code draws a QR.
          if (id.includes("/node_modules/uqr/")) return "uqr";
          return id.includes("/node_modules/") ? "vendor" : undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    // Loopback only. Through this proxy every request reaches the server from 127.0.0.1, so a
    // LAN-facing dev server would let anyone on the network claim first-run setup.
    host: "127.0.0.1",
    proxy: {
      "/ws": {
        target: wsTarget,
        ws: true,
      },
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        // the browser screen's VNC stream
        ws: true,
      },
      "/media": {
        target: apiTarget,
        changeOrigin: true,
      },
      "/healthz": {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: "node",
  },
});
