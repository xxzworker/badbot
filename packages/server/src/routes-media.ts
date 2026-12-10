import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { API_BASE, isTextMimeType, mediaTypeOf, uploadFileType, uploadTooLargeText, type Attachment } from "@pibot/protocol";
import type { HttpDeps } from "./http-deps.js";
import { HttpError, isRecord } from "./errors.js";
import { parseMultipartFile } from "./multipart.js";
import { mediaFilePath, parseByteRange } from "./routes.js";
import { requirePrincipal } from "./auth-http.js";

/** Long side of the pictures chat and the library show; the lightbox and downloads keep the original. */
const THUMB_EDGE = 1024;
// Loaded on first use: a platform without sharp's binary still serves every picture, only at full size.
let loadSharp: Promise<typeof import("sharp").default | undefined> | undefined;

/**
 * A WebP no longer than THUMB_EDGE, made once under dataDir/thumbs (outside media, so backups skip it).
 * Undefined when there is none to make: a GIF may move, an SVG is small, a broken file shows as itself.
 */
async function thumbnailOf(dataDir: string, file: string, source: string): Promise<string | undefined> {
  if (!/\.(png|jpe?g|webp)$/i.test(file)) return undefined;
  const target = join(dataDir, "thumbs", `${file}.webp`);
  if (existsSync(target)) return target;
  loadSharp ??= import("sharp").then((module) => module.default, () => undefined);
  const sharp = await loadSharp;
  if (sharp === undefined) return undefined;
  const partial = `${target}.${randomUUID()}.tmp`;
  try {
    mkdirSync(join(dataDir, "thumbs"), { recursive: true });
    await sharp(source).rotate().resize(THUMB_EDGE, THUMB_EDGE, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toFile(partial);
    renameSync(partial, target);
    return target;
  } catch {
    rmSync(partial, { force: true });
    return undefined;
  }
}

export function registerMediaRoutes(api: FastifyInstance, deps: HttpDeps): void {
api.post("/media", async (request, reply) => {
  requirePrincipal(deps, request);
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !contentType.toLowerCase().includes("multipart/form-data")) {
    throw new HttpError(400, "validation", "请以 multipart 上传文件");
  }
  if (!Buffer.isBuffer(request.body)) {
    throw new HttpError(400, "validation", "请以 multipart 上传文件");
  }
  const uploaded = parseMultipartFile(request.body, contentType);
  // A picker that fails on the phone sends an empty part; storing a zero-byte file only shows a
  // broken bubble to the owner, so refuse it here.
  if (uploaded.data.length === 0) {
    throw new HttpError(400, "validation", "文件内容为空，请重新选择");
  }
  // The name's extension decides, through the same table the composer checks; the browser's MIME type does not.
  const fileType = uploadFileType(uploaded.filename);
  if (fileType === undefined) {
    throw new HttpError(400, "validation", "不支持这种文件");
  }
  if (uploaded.data.length > fileType.maxBytes) {
    throw new HttpError(400, "validation", uploadTooLargeText(fileType));
  }
  if (fileType.kind === "file" && isTextMimeType(fileType.mimeType)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(uploaded.data);
    } catch {
      throw new HttpError(400, "validation", "文本文件必须是合法的 UTF-8 编码");
    }
  }
  // Stored under a random name; the owner's name only travels in the attachment. writeFileSync's default
  // mode (0o666 less the umask) never sets an execute bit.
  const file = `${randomUUID()}${fileType.extension}`;
  const dir = join(deps.dataDir, "media");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), uploaded.data);
  const attachment: Attachment = {
    kind: fileType.kind,
    url: `${API_BASE}/media/${file}`,
    name: uploaded.filename,
    mimeType: fileType.mimeType,
    ...(fileType.kind === "file" ? { size: uploaded.data.length } : {}),
  };
  return reply.code(200).send(attachment);
});

api.get("/media/:file", async (request, reply) => {
  requirePrincipal(deps, request);
  const file = (request.params as { file: string }).file;
  const full = mediaFilePath(deps.dataDir, file);
  if (!existsSync(full)) {
    throw new HttpError(404, "not_found", "文件不存在");
  }
  const { kind, mimeType } = mediaTypeOf(file);
  const wantsThumb = isRecord(request.query) && "thumb" in request.query;
  const thumb = wantsThumb && kind === "image" ? await thumbnailOf(deps.dataDir, file, full) : undefined;
  if (thumb !== undefined) {
    return reply
      .type("image/webp")
      .header("cache-control", "private, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("content-length", String(statSync(thumb).size))
      .send(createReadStream(thumb));
  }
  const size = statSync(full).size;
  // only media the browser plays itself opens inline; documents (and anything unknown) download
  reply
    .type(mimeType)
    .header("cache-control", "private, max-age=31536000, immutable")
    .header("content-disposition", kind === "file" ? "attachment" : "inline")
    .header("x-content-type-options", "nosniff")
    .header("accept-ranges", "bytes");
  const rangeHeader = request.headers.range;
  if (typeof rangeHeader === "string") {
    const range = parseByteRange(rangeHeader, size);
    if (range === undefined) {
      return reply.code(416).header("content-range", `bytes */${String(size)}`).send();
    }
    return reply
      .code(206)
      .header("content-range", `bytes ${String(range.start)}-${String(range.end)}/${String(size)}`)
      .header("content-length", String(range.end - range.start + 1))
      .send(createReadStream(full, { start: range.start, end: range.end }));
  }
  return reply.header("content-length", String(size)).send(createReadStream(full));
});
}
