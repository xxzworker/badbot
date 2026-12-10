import type { FastifyInstance } from "fastify";
import { BRANDING_PATH } from "@pibot/protocol";
import { createBrandingService, isBrandingLogoFile } from "./branding.js";
import type { HttpDeps } from "./http-deps.js";

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (raw.trim() === "*") return true;
  const target = etag.replace(/^W\//i, "");
  for (const part of raw.split(",")) {
    if (part.trim().replace(/^W\//i, "") === target) return true;
  }
  return false;
}

export function registerBrandingRoutes(api: FastifyInstance, deps: HttpDeps): void {
  const branding =
    deps.branding ??
    createBrandingService({
      dataDir: deps.dataDir,
      ...(deps.minPasswordLength !== undefined ? { minPasswordLength: deps.minPasswordLength } : {}),
    });

  api.get(BRANDING_PATH, async (_request, reply) => {
    reply.header("cache-control", "no-cache");
    return branding.info();
  });

  api.get<{ Params: { file: string }; Querystring: { v?: string } }>(
    `${BRANDING_PATH}/:file`,
    async (request, reply) => {
      const { file } = request.params;
      if (!isBrandingLogoFile(file)) {
        return reply.code(404).send({ code: "not_found", message: "图标不存在" });
      }
      const logo = branding.resolveLogo(file);
      if (logo === undefined) {
        return reply.code(404).send({ code: "not_found", message: "图标不存在" });
      }
      const versionMatches = typeof request.query?.v === "string" && request.query.v === logo.hash;
      reply.header(
        "cache-control",
        versionMatches ? "public, max-age=31536000, immutable" : "no-cache",
      );
      reply.header("etag", logo.etag);
      if (matchesIfNoneMatch(request.headers["if-none-match"], logo.etag)) {
        return reply.code(304).send();
      }
      return reply.type(logo.mimeType).send(logo.bytes);
    },
  );
}
