/**
 * Speech to text through an OpenAI-compatible POST /audio/transcriptions (whisper-style).
 * Used by watch_video; the endpoint is the "transcribe" provider slot.
 */
import type { ImageProviderConfig } from "./image.js";
import { userAbortError } from "../abort.js";
import type { InjectedFetch } from "./web.js";

/** Same shape as the image slot: baseUrl ending in /v1, key, model id. */
export type TranscribeProviderConfig = ImageProviderConfig;

export interface TranscribeDeps {
  fetch: InjectedFetch;
  getConfig: () => TranscribeProviderConfig | undefined;
  /** Skip HTTP and return FIXTURE_TRANSCRIPT. */
  fake?: boolean;
}

export interface TranscriptSegment {
  /** seconds from the start of the clip */
  start: number;
  text: string;
}

export const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** OpenAI's upload limit for /audio/transcriptions. */
export const TRANSCRIBE_MAX_BYTES = 25 * 1024 * 1024;
export const FIXTURE_TRANSCRIPT: readonly TranscriptSegment[] = [{ start: 0, text: "（测试转写）" }];
const DEFAULT_MODEL = "whisper-1";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** verbose_json segments when present, else the plain text as one segment at 0. */
export function parseTranscript(parsed: unknown): TranscriptSegment[] {
  const record = asRecord(parsed);
  const segments = record?.["segments"];
  if (Array.isArray(segments)) {
    const result: TranscriptSegment[] = [];
    for (const raw of segments) {
      const segment = asRecord(raw);
      const start = segment?.["start"];
      const text = segment?.["text"];
      if (typeof start !== "number" || typeof text !== "string" || text.trim() === "") continue;
      result.push({ start, text: text.trim() });
    }
    if (result.length > 0) return result;
  }
  const text = record?.["text"];
  return typeof text === "string" && text.trim() !== "" ? [{ start: 0, text: text.trim() }] : [];
}

export interface TranscribeAudioOptions {
  mimeType?: string;
  filename?: string;
}

/** Transcribe one audio file; throws a short Chinese message on any failure. */
export async function transcribeAudio(
  deps: TranscribeDeps,
  audio: Buffer,
  signal?: AbortSignal,
  options?: TranscribeAudioOptions,
): Promise<TranscriptSegment[]> {
  if (deps.fake === true) return [...FIXTURE_TRANSCRIPT];
  const config = deps.getConfig();
  if (config === undefined || config.baseUrl.trim() === "") throw new Error("语音转文字未配置接口地址");
  if (audio.length > TRANSCRIBE_MAX_BYTES) throw new Error("声音超过 25 MB");
  const form = new FormData();
  const mimeType = options?.mimeType?.trim() || "audio/mpeg";
  const filename = options?.filename?.trim() || "audio.mp3";
  form.append("file", new Blob([new Uint8Array(audio)], { type: mimeType }), filename);
  form.append("model", config.model !== undefined && config.model !== "" ? config.model : DEFAULT_MODEL);
  form.append("response_format", "verbose_json");
  const timeout = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await deps.fetch(`${config.baseUrl.trim().replace(/\/$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: config.apiKey !== undefined && config.apiKey !== "" ? { authorization: `Bearer ${config.apiKey}` } : {},
      body: form,
      signal: signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    // The turn was stopped: do not report it as a slow endpoint.
    if (signal?.aborted === true) throw userAbortError();
    if (timeout.aborted) throw new Error("转写超时");
    throw error;
  }
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    throw new Error("接口没有返回 JSON");
  }
  return parseTranscript(parsed);
}
