import { Readable } from "node:stream";
import type { FastifyError, FastifyInstance, FastifyRequest } from "fastify";
import type { HookAccepted, HookDelivery, HookTokenResult, HookView } from "@pibot/protocol";
import { hmacSha256Matches, newApiToken, readBearer, safeEqual, sha256Hex } from "./auth.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import { requirePrincipal } from "./auth-http.js";
import type { HttpDeps } from "./http-deps.js";

/** External-event tokens live in settings, hashed; the raw token is shown once. */
const SETTINGS_HOOK_PREFIX = "hook_token:";
const SETTINGS_HOOK_LOG_PREFIX = "hook_log:";
const MAX_HOOK_BYTES = 16 * 1024;
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;
const HOOK_LOG_MAX = 20;
const HOOK_PREVIEW_CHARS = 80;

interface StoredHookToken {
  hash: string;
  prefix: string;
  createdAt: number;
}

interface RateWindow {
  windowStart: number;
  count: number;
}

function hookKey(botId: string): string {
  return `${SETTINGS_HOOK_PREFIX}${botId}`;
}

function logKey(botId: string): string {
  return `${SETTINGS_HOOK_LOG_PREFIX}${botId}`;
}

function previewOf(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= HOOK_PREVIEW_CHARS) return line;
  return `${line.slice(0, HOOK_PREVIEW_CHARS)}…`;
}

function readLog(deps: HttpDeps, botId: string): HookDelivery[] {
  const raw = deps.store.settings.get(logKey(botId));
  if (!Array.isArray(raw)) return [];
  const out: HookDelivery[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const at = item["at"];
    const source = item["source"];
    const preview = item["preview"];
    if (typeof at !== "number" || typeof source !== "string" || typeof preview !== "string") continue;
    out.push({ at, source, preview });
  }
  return out;
}

function appendLog(deps: HttpDeps, botId: string, source: string, body: string): void {
  const entry: HookDelivery = { at: deps.now(), source, preview: previewOf(body) };
  deps.store.settings.set(logKey(botId), [entry, ...readLog(deps, botId)].slice(0, HOOK_LOG_MAX));
}

function readStored(deps: HttpDeps, botId: string): StoredHookToken | undefined {
  const raw = deps.store.settings.get(hookKey(botId));
  if (!isRecord(raw)) return undefined;
  const hash = raw["hash"];
  const prefix = raw["prefix"];
  const createdAt = raw["createdAt"];
  if (
    typeof hash !== "string" ||
    typeof prefix !== "string" ||
    typeof createdAt !== "number"
  ) {
    return undefined;
  }
  return { hash, prefix, createdAt };
}

function viewOf(stored: StoredHookToken | undefined, recent: HookDelivery[] = []): HookView {
  if (stored === undefined) return { configured: false };
  return { configured: true, prefix: stored.prefix, createdAt: stored.createdAt, recent };
}

function requireBot(deps: HttpDeps, botId: string): void {
  if (deps.store.bots.get(botId) === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${botId}`);
  }
}

type RequestWithRawBody = FastifyRequest & { rawBody?: string };

function rawBodyOf(request: FastifyRequest): string {
  const raw = (request as RequestWithRawBody).rawBody;
  return typeof raw === "string" ? raw : bodyText(request.body);
}

function signatureHeader(request: FastifyRequest): string | undefined {
  const hub = request.headers["x-hub-signature-256"];
  if (typeof hub === "string" && hub.trim() !== "") return hub;
  const pibot = request.headers["x-pibot-signature"];
  return typeof pibot === "string" && pibot.trim() !== "" ? pibot : undefined;
}

function deliveryIdOf(request: FastifyRequest, botId: string): string | undefined {
  for (const [header, label] of [
    ["x-github-delivery", "github"],
    ["x-gitlab-event-uuid", "gitlab"],
    ["idempotency-key", "idempotency"],
  ] as const) {
    const value = request.headers[header];
    if (typeof value === "string" && value.trim() !== "") {
      return `webhook:${sha256Hex(`${botId}:${label}:${value.trim()}`)}`;
    }
  }
  return undefined;
}

function authorizeHook(deps: HttpDeps, request: FastifyRequest, botId: string): void {
  const stored = readStored(deps, botId);
  if (stored === undefined) {
    throw new HttpError(401, "unauthorized", "外部事件令牌无效");
  }
  const signature = signatureHeader(request);
  if (signature !== undefined) {
    const secret = deps.secrets.getHookToken(botId);
    if (secret === undefined || !hmacSha256Matches(secret, rawBodyOf(request), signature)) {
      throw new HttpError(401, "unauthorized", "外部事件签名无效");
    }
    return;
  }
  const query = isRecord(request.query) ? request.query : {};
  const presented = readBearer(request.headers.authorization) ?? stringField(query, "token");
  if (presented === undefined || presented === "" || !safeEqual(sha256Hex(presented), stored.hash)) {
    throw new HttpError(401, "unauthorized", "外部事件令牌无效");
  }
}

/** JSON bodies arrive parsed; text bodies arrive as strings. */
function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined || body === null) return "";
  return JSON.stringify(body, null, 2);
}

function routeError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const statusCode = (error as FastifyError).statusCode;
  if (statusCode === 413) {
    return new HttpError(413, "payload_too_large", "外部事件不能超过 16 KB");
  }
  if (statusCode === 415) {
    return new HttpError(415, "unsupported_media_type", "只接受 JSON 或文本请求体");
  }
  return new HttpError(500, "internal", "服务器内部错误");
}

export async function registerHookRoutes(api: FastifyInstance, deps: HttpDeps): Promise<void> {
  const rate = new Map<string, RateWindow>();

  api.get("/bots/:id/hook", async (request: FastifyRequest) => {
    requirePrincipal(deps, request);
    const botId = (request.params as { id: string }).id;
    requireBot(deps, botId);
    return viewOf(readStored(deps, botId), readLog(deps, botId));
  });

  api.post("/bots/:id/hook", async (request: FastifyRequest, reply) => {
    requirePrincipal(deps, request);
    const botId = (request.params as { id: string }).id;
    requireBot(deps, botId);
    const { token, prefix } = newApiToken();
    const stored: StoredHookToken = {
      hash: sha256Hex(token),
      prefix,
      createdAt: deps.now(),
    };
    deps.store.settings.set(hookKey(botId), stored);
    deps.secrets.setHookToken(botId, token);
    const body: HookTokenResult = { token, view: viewOf(stored, readLog(deps, botId)) };
    return reply.header("cache-control", "no-store").send(body);
  });

  api.delete("/bots/:id/hook", async (request: FastifyRequest, reply) => {
    requirePrincipal(deps, request);
    const botId = (request.params as { id: string }).id;
    requireBot(deps, botId);
    deps.store.settings.set(hookKey(botId), null);
    deps.secrets.setHookToken(botId, null);
    return reply.code(204).send();
  });

  // Encapsulated so the 16 KB body limit and text parser stay off every other route.
  await api.register(async (hooks) => {
    hooks.addHook("preParsing", async (request, _reply, payload) => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of payload as AsyncIterable<Buffer | string>) {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        total += bytes.byteLength;
        if (total > MAX_HOOK_BYTES) {
          throw new HttpError(413, "payload_too_large", "外部事件不能超过 16 KB");
        }
        chunks.push(bytes);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      (request as RequestWithRawBody).rawBody = raw;
      return Readable.from([raw]);
    });
    hooks.addContentTypeParser(
      "text/plain",
      { parseAs: "string", bodyLimit: MAX_HOOK_BYTES },
      (request, body, done) => {
        const text = typeof body === "string" ? body : Buffer.isBuffer(body) ? body.toString("utf8") : "";
        (request as RequestWithRawBody).rawBody = text;
        done(null, text);
      },
    );

    hooks.setErrorHandler((error, _request, reply) => {
      const mapped = routeError(error);
      if (mapped.statusCode >= 500) {
        // A bare server logger: the request logger would include ?token= in the URL.
        api.log.error({ err: error }, "hook delivery failed");
      }
      return reply.code(mapped.statusCode).send(mapped.toBody());
    });

    // logLevel "warn" keeps the query token out of the access log.
    hooks.post(
      "/hooks/:botId",
      { bodyLimit: MAX_HOOK_BYTES, logLevel: "warn" },
      async (request: FastifyRequest, reply) => {
        const botId = (request.params as { botId: string }).botId;
        requireBot(deps, botId);

        authorizeHook(deps, request, botId);

        const text = bodyText(request.body);
        if (text.trim() === "") {
          throw new HttpError(400, "validation", "请求体不能为空");
        }
        if (deps.deliverExternalEvent === undefined) {
          throw new HttpError(503, "unavailable", "外部事件投递未配置");
        }
        const deliveryId = deliveryIdOf(request, botId);
        if (deliveryId !== undefined && deps.inbox?.claimReceipt !== undefined) {
          // A delivery that later hits the unattended limit remains claimed by design.
          if (!deps.inbox.claimReceipt(deliveryId)) return reply.code(202).send({ accepted: true });
        }

        const now = deps.now();
        const window = rate.get(botId);
        if (window === undefined || now - window.windowStart >= RATE_WINDOW_MS) {
          rate.set(botId, { windowStart: now, count: 1 });
        } else if (window.count >= RATE_LIMIT) {
          throw new HttpError(429, "rate_limited", "外部事件太频繁，请稍后再试");
        } else {
          window.count += 1;
        }

        const sourceHeader = request.headers["x-pibot-source"];
        const source =
          typeof sourceHeader === "string" && sourceHeader.trim() !== ""
            ? sourceHeader.trim()
            : "webhook";

        appendLog(deps, botId, source, text);
        deps.deliverExternalEvent(botId, source, text);

        const body: HookAccepted = { accepted: true };
        return reply.code(202).send(body);
      },
    );
  });
}
