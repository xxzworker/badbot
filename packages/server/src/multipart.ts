import { HttpError } from "./errors.js";

export interface UploadedFile {
  fieldName: string;
  filename: string;
  mimeType: string;
  data: Buffer;
}

function indexOf(haystack: Buffer, needle: Buffer, from: number): number {
  return haystack.indexOf(needle, from);
}

/** A boundary occupies its own line; an occurrence inside file bytes is ordinary data. */
function boundaryIndex(body: Buffer, delimiter: Buffer, from: number): number {
  let index = body.indexOf(delimiter, from);
  while (index >= 0) {
    const after = index + delimiter.length;
    const lineStart = index === 0 || body.toString("latin1", index - 2, index) === "\r\n";
    const suffix = body.toString("latin1", after, after + 2);
    const closing = suffix === "--" && (after + 2 === body.length || body.toString("latin1", after + 2, after + 4) === "\r\n");
    if (lineStart && (suffix === "\r\n" || closing)) return index;
    index = body.indexOf(delimiter, index + delimiter.length);
  }
  return -1;
}

/**
 * Minimal multipart/form-data parser for a single `file` part.
 * Avoids a runtime dependency on @fastify/multipart.
 */
export function parseMultipartFile(body: Buffer, contentType: string): UploadedFile {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundaryRaw = match?.[1] ?? match?.[2];
  if (boundaryRaw === undefined || boundaryRaw === "") {
    throw new HttpError(400, "validation", "无效的上传格式");
  }
  const delim = Buffer.from(`--${boundaryRaw}`);
  const headerSep = Buffer.from("\r\n\r\n");
  let start = boundaryIndex(body, delim, 0);
  if (start < 0) {
    throw new HttpError(400, "validation", "无效的上传格式");
  }
  start += delim.length;
  if (body.subarray(start, start + 2).equals(Buffer.from("\r\n"))) {
    start += 2;
  }

  while (start < body.length) {
    const next = boundaryIndex(body, delim, start);
    if (next < 0) break;
    let part = body.subarray(start, next);
    if (part.length >= 2 && part.subarray(part.length - 2).equals(Buffer.from("\r\n"))) {
      part = part.subarray(0, part.length - 2);
    }
    const sep = indexOf(part, headerSep, 0);
    if (sep < 0) {
      start = next + delim.length;
      if (body.subarray(start, start + 2).equals(Buffer.from("\r\n"))) start += 2;
      continue;
    }
    const headers = part.subarray(0, sep).toString("utf8");
    const data = part.subarray(sep + headerSep.length);
    const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headers);
    if (disposition === null) {
      start = next + delim.length;
      continue;
    }
    const disp = disposition[1] ?? "";
    const nameMatch = /(?:^|;)\s*name="([^"]+)"/i.exec(disp);
    const fileMatch = /filename="([^"]*)"/i.exec(disp);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
    const fieldName = nameMatch?.[1] ?? "";
    if (fieldName === "file") {
      const mimeType = (typeMatch?.[1] ?? "application/octet-stream").trim();
      const filename = fileMatch?.[1] ?? "upload";
      return { fieldName, filename, mimeType, data };
    }
    start = next + delim.length;
    if (body.subarray(start, start + 2).equals(Buffer.from("\r\n"))) start += 2;
  }
  throw new HttpError(400, "validation", "请选择要上传的文件");
}
