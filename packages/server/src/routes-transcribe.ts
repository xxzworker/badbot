import type { FastifyInstance } from "fastify";
import { TRANSCRIBE_MAX_BYTES, transcribeAudio, type TranscribeProviderConfig } from "@pibot/core";
import { TRANSCRIBE_PATH, type TranscribeResult } from "@pibot/protocol";
import type { HttpDeps } from "./http-deps.js";
import { HttpError } from "./errors.js";
import { transcribeEndpoint } from "./transcribe-config.js";
import { requirePrincipal } from "./auth-http.js";
import { parseMultipartFile } from "./multipart.js";

export const TRANSCRIBE_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/opus",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
]);

function transcribeConfig(deps: HttpDeps): TranscribeProviderConfig | undefined {
  return transcribeEndpoint(deps.store.settings, deps.secrets);
}

export function transcribeAvailable(deps: HttpDeps): boolean {
  return process.env["PIBOT_FAKE_MODEL"] === "1" || transcribeConfig(deps) !== undefined;
}

export function registerTranscribeRoutes(api: FastifyInstance, deps: HttpDeps): void {
  api.post(TRANSCRIBE_PATH, async (request, reply) => {
    requirePrincipal(deps, request);
    if (!transcribeAvailable(deps)) {
      throw new HttpError(409, "conflict", "还没有配置语音转文字接口");
    }
    const contentType = request.headers["content-type"];
    if (typeof contentType !== "string" || !contentType.toLowerCase().includes("multipart/form-data") || !Buffer.isBuffer(request.body)) {
      throw new HttpError(400, "validation", "请以 multipart 上传音频");
    }
    const uploaded = parseMultipartFile(request.body, contentType);
    const mimeType = uploaded.mimeType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
    if (!TRANSCRIBE_MIMES.has(mimeType)) {
      throw new HttpError(400, "validation", "仅支持 WebM、OGG、MP4、M4A、MP3 或 WAV 音频");
    }
    if (uploaded.data.length > TRANSCRIBE_MAX_BYTES) {
      throw new HttpError(413, "validation", "音频不能超过 25 MB");
    }
    try {
      const segments = await transcribeAudio(
        {
          fetch: deps.fetchFn,
          getConfig: () => transcribeConfig(deps),
          fake: process.env["PIBOT_FAKE_MODEL"] === "1",
        },
        uploaded.data,
        undefined,
        { mimeType, filename: uploaded.filename },
      );
      const result: TranscribeResult = { text: segments.map((segment) => segment.text).join(" ").trim() };
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof Error && error.message === "声音超过 25 MB") {
        throw new HttpError(413, "validation", "音频不能超过 25 MB");
      }
      throw new HttpError(502, "upstream", "语音转文字失败，请稍后重试");
    }
  });
}
