/**
 * generate_image — pictures from an OpenAI-compatible image API, optionally from reference images.
 * The request shape follows the model family; a relay's routing prefix ("codex/gpt-image-2") is
 * sent unchanged but ignored when picking the family.
 */
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { stringEnum } from "../tool-schema.js";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { Attachment } from "@pibot/protocol";
import { Type } from "typebox";
import { abortable, throwIfAborted, userAbortError } from "../abort.js";
import { isInside, mediaFileNameOf } from "./attach-file.js";
import { textToolResult } from "./result.js";
import type { InjectedFetch } from "./web.js";

/** High-resolution pictures often take more than two minutes. */
export const IMAGE_TIMEOUT_MS = 300_000;
export const MAX_IMAGE_REFERENCES = 4;
export const MAX_IMAGE_REFERENCE_BYTES = 20 * 1024 * 1024;
const RETRY_DELAYS_MS = [2_000, 6_000];
const MAX_RETRY_AFTER_MS = 30_000;
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** 1×1 transparent PNG. Used in fake mode so tests never hit the network. */
export const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const ASPECTS = ["1:1", "3:4", "4:3", "9:16", "16:9"] as const;
type Aspect = (typeof ASPECTS)[number];

export interface ImageProviderConfig {
  baseUrl: string;
  apiKey?: string;
  model?: string;
}

export interface ImageReference {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
}

export interface GenerateImageDeps {
  fetch: InjectedFetch;
  writeMedia: (fileName: string, bytes: Uint8Array, mimeType: string) => Attachment;
  getConfig: () => ImageProviderConfig | undefined;
  /** Called once after a call has written one or more pictures. */
  onPictures?: (model: string, count: number) => void;
  /** a chat picture URL or workspace path to bytes; readImageReference in production */
  readReference?: (reference: string) => Promise<ImageReference>;
  /** Skip HTTP and write FIXTURE_PNG. */
  fake?: boolean;
  newId?: () => string;
  /** Test hook for the waits between retries. */
  sleep?: (milliseconds: number) => Promise<void>;
}

const schema = Type.Object({
  prompt: Type.String({ description: "想要的画面；改一张已有的图时只写要改的地方" }),
  aspect: Type.Optional(stringEnum(ASPECTS, { description: "画面比例，默认 1:1" })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4, description: "一次出几张，默认 1" })),
  references: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: MAX_IMAGE_REFERENCES,
      description: "参考图：对话里出现过的图片地址，或工作区里的图片路径",
    }),
  ),
  model: Type.Optional(Type.String({ description: "不填用设置里的默认模型；用户点名要某个模型时才填" })),
  name: Type.Optional(Type.String({ description: "图片名，用户下载时就叫这个，比如「林夏-正面」；不填是一串随机字符" })),
});

type Family = "gpt-image" | "dall-e" | "seedream" | "other";

function bareModel(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1).toLowerCase();
}

function familyOf(model: string): Family {
  const bare = bareModel(model);
  // No model leaves the choice to the service; OpenAI-style relays then use a gpt-image model.
  if (bare === "" || bare.startsWith("gpt-image")) return "gpt-image";
  if (bare.startsWith("dall-e")) return "dall-e";
  if (bare.includes("seedream")) return "seedream";
  return "other";
}

const SIZES = {
  // Seedream 2K (volcengine.com/docs/82379/1666946); gpt-image-2 takes any multiple of 16 up to 3840.
  large: { "1:1": "2048x2048", "3:4": "1728x2304", "4:3": "2304x1728", "9:16": "1440x2560", "16:9": "2560x1440" },
  // gpt-image-1 and 1.5 know only these three.
  gptImage: { "1:1": "1024x1024", "3:4": "1024x1536", "4:3": "1536x1024", "9:16": "1024x1536", "16:9": "1536x1024" },
  dallE: { "1:1": "1024x1024", "3:4": "1024x1792", "4:3": "1792x1024", "9:16": "1024x1792", "16:9": "1792x1024" },
  other: { "1:1": "1024x1024", "3:4": "768x1024", "4:3": "1024x768", "9:16": "720x1280", "16:9": "1280x720" },
} satisfies Record<string, Record<Aspect, string>>;

function sizeFor(model: string, aspect: Aspect): string {
  const family = familyOf(model);
  if (family === "seedream" || bareModel(model).startsWith("gpt-image-2")) return SIZES.large[aspect];
  if (family === "gpt-image") return SIZES.gptImage[aspect];
  if (family === "dall-e") return SIZES.dallE[aspect];
  return SIZES.other[aspect];
}

/** PNG, JPEG or WebP by their first bytes; anything else is not a picture we keep. */
export function imageType(bytes: Uint8Array): { extension: string; mimeType: string } | undefined {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { extension: "png", mimeType: "image/png" };
  if (starts(0xff, 0xd8, 0xff)) return { extension: "jpg", mimeType: "image/jpeg" };
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { extension: "webp", mimeType: "image/webp" };
  }
  return undefined;
}

/** A chat picture URL or a workspace path, read only when it is an image inside one of the two. */
export async function readImageReference(
  dirs: { cwd: string; mediaDir: string },
  reference: string,
): Promise<ImageReference> {
  const mediaName = mediaFileNameOf(reference);
  const root = mediaName === undefined ? dirs.cwd : dirs.mediaDir;
  let rootPath: string;
  let path: string;
  try {
    rootPath = await realpath(root);
    path = await realpath(resolve(root, mediaName ?? reference));
  } catch {
    throw new Error(`找不到参考图：${reference}；用对话里出现过的图片地址，或工作区里的图片路径`);
  }
  if (!isInside(rootPath, path)) throw new Error(`参考图只能是对话里的图片或工作区里的文件：${reference}`);
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`参考图不是文件：${reference}`);
  if (info.size > MAX_IMAGE_REFERENCE_BYTES) throw new Error(`参考图超过 20 MB：${reference}`);
  const bytes = await readFile(path);
  const type = imageType(bytes);
  if (type === undefined) throw new Error(`参考图不是 PNG、JPEG 或 WebP：${reference}`);
  return { bytes, mimeType: type.mimeType, name: basename(path) };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstImagePayload(parsed: unknown): { b64?: string; url?: string } {
  const data = asRecord(parsed)?.["data"];
  const first = Array.isArray(data) ? asRecord(data[0]) : undefined;
  const b64 = first?.["b64_json"];
  const url = first?.["url"];
  return {
    ...(typeof b64 === "string" ? { b64 } : {}),
    ...(typeof url === "string" ? { url } : {}),
  };
}

/** The service's own words, so the owner can see what it objected to. */
function providerMessage(body: string): string | undefined {
  let message: unknown;
  try {
    const record = asRecord(JSON.parse(body));
    message = asRecord(record?.["error"])?.["message"] ?? record?.["message"];
  } catch {
    // some relays answer errors in plain text
  }
  const text = (typeof message === "string" ? message : body).trim().slice(0, 200);
  return text === "" ? undefined : text;
}

class ImageHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string | undefined,
    readonly retryAfterMs: number | undefined,
  ) {
    super(`HTTP ${String(status)}`);
    this.name = "ImageHttpError";
  }
}

const TIMEOUT_MESSAGE = "生图超时（5 分钟）；可以再来一次，一直超时就告诉用户这家生图服务太慢";

function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const seconds = Number(trimmed);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(trimmed) - Date.now();
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : undefined;
}

async function httpError(response: Response): Promise<ImageHttpError> {
  return new ImageHttpError(response.status, providerMessage(await response.text()), retryAfterMs(response.headers.get("retry-after")));
}

/** Throttling, a busy service and a dropped connection are worth another try; nothing else is. */
function retryable(error: unknown): boolean {
  if (error instanceof ImageHttpError) return RETRY_STATUSES.has(error.status);
  return error instanceof TypeError;
}

/** What the model reads when a picture failed; it relays the gist to the owner. */
function failureMessage(error: unknown, edit: boolean): string {
  if (error instanceof ImageHttpError) {
    if (edit && (error.status === 404 || error.status === 405)) {
      return "这个生图服务不支持参考图（没有 /images/edits）；告诉用户换一个支持改图的模型或服务";
    }
    const hint =
      error.status === 401 || error.status === 403
        ? "检查生图服务的密钥"
        : error.status === 429
          ? "服务限流了，稍后再试"
          : error.status >= 500
            ? "服务出错了，稍后再试"
            : "换个说法或参数再试，不行就告诉用户";
    return `生图失败（HTTP ${String(error.status)}${error.detail === undefined ? "" : `：${error.detail}`}）；${hint}`;
  }
  if (error instanceof TypeError) return `生图失败：连不上生图服务（${error.message}）；检查接口地址`;
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("生图") ? message : `生图失败：${message}`;
}

interface ImageRequest {
  root: string;
  apiKey: string | undefined;
  model: string;
  prompt: string;
  size: string;
  references: readonly ImageReference[];
}

/** One HTTP call; `fidelity` asks gpt-image edits to keep faces and details of the references. */
function requestFor(request: ImageRequest, fidelity: boolean): { url: string; init: RequestInit } {
  const { root, apiKey, model, prompt, size, references } = request;
  const family = familyOf(model);
  const headers: Record<string, string> = apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` };
  if (family === "gpt-image" && references.length > 0) {
    const form = new FormData();
    if (model !== "") form.append("model", model);
    form.append("prompt", prompt);
    form.append("size", size);
    if (fidelity) form.append("input_fidelity", "high");
    for (const reference of references) {
      form.append("image[]", new Blob([Buffer.from(reference.bytes)], { type: reference.mimeType }), reference.name);
    }
    return { url: `${root}/images/edits`, init: { method: "POST", headers, body: form } };
  }
  const body: Record<string, unknown> = { prompt, size };
  if (model !== "") body["model"] = model;
  // gpt-image always answers in base64 and rejects response_format; Seedream has no n.
  if (family !== "seedream") body["n"] = 1;
  if (family !== "gpt-image") body["response_format"] = "b64_json";
  if (family === "seedream") body["watermark"] = false;
  if (references.length > 0) {
    const images = references.map((item) => `data:${item.mimeType};base64,${Buffer.from(item.bytes).toString("base64")}`);
    body["image"] = images.length === 1 ? images[0] : images;
  }
  headers["content-type"] = "application/json";
  return { url: `${root}/images/generations`, init: { method: "POST", headers, body: JSON.stringify(body) } };
}

export function createGenerateImageTool(deps: GenerateImageDeps) {
  const written = new Map<string, { text: string; attachments: Attachment[] }>();
  const newId = deps.newId ?? (() => randomUUID());
  const sleep = deps.sleep ?? ((milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds)));

  /** One try: the request and, when the service answers with a link, the picture behind it. */
  async function download(request: ImageRequest, fidelity: boolean, signal: AbortSignal | undefined): Promise<Uint8Array> {
    const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    const stop = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      const { url, init } = requestFor(request, fidelity);
      const response = await deps.fetch(url, { ...init, signal: stop });
      if (!response.ok) throw await httpError(response);
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("生图接口没有返回 JSON；这个地址可能不是生图接口，告诉用户检查设置");
      }
      const payload = firstImagePayload(parsed);
      if (payload.b64 !== undefined) return Buffer.from(payload.b64, "base64");
      if (payload.url === undefined) throw new Error("生图接口没有返回图片；这个服务可能不支持生图，告诉用户换一个");
      const image = await deps.fetch(payload.url, { signal: stop });
      if (!image.ok) throw await httpError(image);
      return new Uint8Array(await image.arrayBuffer());
    } catch (error) {
      // A stopped turn is not a slow image service, wherever the request or its body was cut off.
      if (signal?.aborted === true) throw userAbortError();
      if (timeout.aborted) throw new Error(TIMEOUT_MESSAGE);
      throw error;
    }
  }

  async function withRetries(attempt: () => Promise<Uint8Array>, signal: AbortSignal | undefined): Promise<Uint8Array> {
    for (let tries = 0; ; tries += 1) {
      try {
        return await attempt();
      } catch (error) {
        const delay = RETRY_DELAYS_MS[tries];
        if (delay === undefined || !retryable(error) || signal?.aborted === true) throw error;
        await abortable(sleep(error instanceof ImageHttpError ? (error.retryAfterMs ?? delay) : delay), signal);
      }
    }
  }

  async function generate(request: ImageRequest, signal: AbortSignal | undefined): Promise<Uint8Array> {
    const bare = bareModel(request.model);
    const fidelity = request.references.length > 0 && bare.startsWith("gpt-image") && !bare.includes("mini");
    try {
      return await withRetries(() => download(request, fidelity, signal), signal);
    } catch (error) {
      // Not every gpt-image model or relay takes input_fidelity; the edit still works without it.
      if (fidelity && error instanceof ImageHttpError && error.status === 400 && /input_fidelity/i.test(error.detail ?? "")) {
        return await withRetries(() => download(request, false, signal), signal);
      }
      throw error;
    }
  }

  return defineTool({
    name: "generate_image",
    label: "生成图片",
    description:
      "生成图片，结果直接显示在对话里，不用再贴地址。只在用户要图时用；图表、表格这类数据可视化用代码画，不要生图。" +
      "方向没定时用 count 出几张让用户挑。要人物、场景或画风前后一致，就把定稿的图放进 references；" +
      "用户定了稿，把图片地址记进记忆，以后画同一个角色或场景时拿出来用。改一张图时只放那一张，prompt 只写要改的地方。",
    parameters: schema,
    async execute(toolCallId, params, signal) {
      throwIfAborted(signal);
      const done = written.get(toolCallId);
      if (done !== undefined) return textToolResult(done.text, { attachments: done.attachments });
      const prompt = params.prompt.trim();
      if (prompt === "") throw new Error("prompt 不能为空");

      const config = deps.fake === true ? undefined : deps.getConfig();
      if (deps.fake !== true && (config === undefined || config.baseUrl.trim() === "")) {
        throw new Error("生图服务未配置接口地址：告诉用户在 设置 → 模型 里填生图接口，别自己重试");
      }
      const model = params.model?.trim() || config?.model?.trim() || "";
      const referencePaths = params.references ?? [];
      if (referencePaths.length > MAX_IMAGE_REFERENCES) throw new Error(`参考图最多 ${String(MAX_IMAGE_REFERENCES)} 张`);
      if (referencePaths.length > 0 && familyOf(model) === "dall-e") {
        throw new Error("dall-e 模型不支持参考图；告诉用户换 gpt-image 之类支持改图的模型");
      }
      const readReference = deps.readReference;
      if (referencePaths.length > 0 && readReference === undefined) throw new Error("这里读不到参考图");
      const references = readReference === undefined ? [] : await Promise.all(referencePaths.map((path) => readReference(path)));

      const aspect = params.aspect ?? "1:1";
      const request: ImageRequest = {
        root: config?.baseUrl.trim().replace(/\/+$/, "") ?? "",
        apiKey: config?.apiKey === undefined || config.apiKey === "" ? undefined : config.apiKey,
        model,
        prompt,
        size: sizeFor(model, aspect),
        references,
      };
      const generated = { toolCallId, prompt, ...(model === "" ? {} : { model }) };
      const count = params.count ?? 1;
      // Only the name shown and downloaded; the file on disk keeps its random id.
      const name = (params.name ?? "").trim().replace(/[\\/]+/g, "-").replace(/\.(png|jpe?g|webp)$/i, "");
      const makeOne = async (index: number): Promise<Attachment> => {
        const bytes = deps.fake === true ? FIXTURE_PNG : await generate(request, signal);
        const type = imageType(bytes);
        if (type === undefined) throw new Error("生图接口返回的不是 PNG、JPEG 或 WebP 图片");
        const attachment = deps.writeMedia(`${newId()}.${type.extension}`, bytes, type.mimeType);
        const numbered = count > 1 ? `${name}-${String(index + 1)}` : name;
        return { ...attachment, ...(name === "" ? {} : { name: `${numbered}.${type.extension}` }), generated };
      };

      const edit = references.length > 0 && familyOf(model) === "gpt-image";
      const results = await Promise.allSettled(Array.from({ length: count }, (_, index) => makeOne(index)));
      throwIfAborted(signal);
      const attachments = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      const failures = results.flatMap((result) => (result.status === "rejected" ? [failureMessage(result.reason, edit)] : []));
      if (attachments.length === 0) throw new Error(failures[0] ?? "生图失败");
      const failed = failures.length === 0 ? "" : `；另有 ${String(failures.length)} 张失败：${[...new Set(failures)].join("；")}`;
      const text = `已生成 ${String(attachments.length)} 张图片，用户已经看到了：${attachments.map((item) => item.url).join("、")}${failed}`;
      written.set(toolCallId, { text, attachments });
      deps.onPictures?.(model === "" ? "image" : model, attachments.length);
      return textToolResult(text, { attachments });
    },
  });
}
