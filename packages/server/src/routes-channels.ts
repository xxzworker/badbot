import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  FeishuChannelView,
  TelegramChannelView,
  UpdateFeishuChannelRequest,
  UpdateTelegramChannelRequest,
} from "@pibot/protocol";
import type { FeishuChannelLike } from "./channels/feishu.js";
import type { TelegramChannelLike } from "./channels/telegram.js";
import { HttpError, isRecord } from "./errors.js";
import { applyPersonaChange } from "./http-parse.js";
import { requirePrincipal } from "./auth-http.js";
import type { HttpDeps } from "./http-deps.js";

function telegramOf(deps: HttpDeps): TelegramChannelLike {
  const channel = deps.telegram;
  if (channel === undefined) {
    throw new HttpError(503, "unavailable", "Telegram 通道未配置");
  }
  return channel;
}

function feishuOf(deps: HttpDeps): FeishuChannelLike {
  const channel = deps.feishu;
  if (channel === undefined) {
    throw new HttpError(503, "unavailable", "飞书通道未配置");
  }
  return channel;
}

function asBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  }
  return body;
}

function parsePairing(raw: unknown): "start" | "cancel" {
  if (raw !== "start" && raw !== "cancel") {
    throw new HttpError(400, "validation", "pairing 必须是 start 或 cancel", { pairing: "配对操作无效" });
  }
  return raw;
}

/** Connecting a channel with no bot bound binds the first one, so messages are not dropped. */
function withDefaultBot<T extends { botId?: string | null }>(request: T, connecting: boolean, current: string | null, deps: HttpDeps): T {
  if (!connecting || request.botId !== undefined || current !== null) return request;
  const first = deps.store.bots.list()[0];
  return first === undefined ? request : { ...request, botId: first.id };
}

function parseUpdate(body: unknown, deps: HttpDeps): UpdateTelegramChannelRequest {
  const record = asBody(body);
  const request: UpdateTelegramChannelRequest = {};
  if ("enabled" in record) {
    if (typeof record["enabled"] !== "boolean") {
      throw new HttpError(400, "validation", "enabled 必须是布尔值", { enabled: "请选择开或关" });
    }
    request.enabled = record["enabled"];
  }
  if ("token" in record) {
    if (typeof record["token"] !== "string") {
      throw new HttpError(400, "validation", "Token 无效", { token: "Token 无效" });
    }
    request.token = record["token"];
  }
  if ("botId" in record) {
    request.botId = parseBotId(record["botId"], deps);
  }
  if ("pairing" in record) request.pairing = parsePairing(record["pairing"]);
  return request;
}

function parseBotId(botId: unknown, deps: HttpDeps): string | null {
  if (botId !== null && typeof botId !== "string") {
    throw new HttpError(400, "validation", "机器人无效", { botId: "机器人无效" });
  }
  if (typeof botId === "string" && botId !== "") {
    if (deps.store.bots.get(botId) === undefined) {
      throw new HttpError(400, "validation", "未找到该机器人", { botId: "未找到该机器人" });
    }
    return botId;
  }
  return null;
}

function parseOptionalSecret(record: Record<string, unknown>, key: string, label: string): string | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== "string") {
    throw new HttpError(400, "validation", `${label}无效`, { [key]: `${label}无效` });
  }
  return value;
}

function parseFeishuUpdate(body: unknown, deps: HttpDeps): UpdateFeishuChannelRequest {
  const record = asBody(body);
  const request: UpdateFeishuChannelRequest = {};
  if ("enabled" in record) {
    if (typeof record["enabled"] !== "boolean") {
      throw new HttpError(400, "validation", "enabled 必须是布尔值", { enabled: "请选择开或关" });
    }
    request.enabled = record["enabled"];
  }
  if ("appId" in record) {
    const appId = record["appId"];
    if (appId !== null && typeof appId !== "string") {
      throw new HttpError(400, "validation", "App ID 无效", { appId: "App ID 无效" });
    }
    request.appId = typeof appId === "string" ? appId : null;
  }
  const appSecret = parseOptionalSecret(record, "appSecret", "App Secret");
  if (appSecret !== undefined) request.appSecret = appSecret;
  if ("botId" in record) request.botId = parseBotId(record["botId"], deps);
  if ("pairing" in record) request.pairing = parsePairing(record["pairing"]);
  return request;
}

/** A bot's prompt is fixed per session, so a channel change reopens the bots it was bound to. */
async function refreshBoundBots(deps: HttpDeps, previous: string | null, current: string | null): Promise<void> {
  const ids = new Set([previous, current].filter((id): id is string => id !== null && id !== ""));
  for (const id of ids) {
    if (deps.store.bots.get(id) === undefined) continue;
    await applyPersonaChange(deps, id);
  }
}

/**
 * GET/PUT /channels/telegram and /channels/feishu.
 * Call from registerHttpRoutes inside the API_BASE plugin (no extra prefix).
 */
export function registerChannelRoutes(api: FastifyInstance, deps: HttpDeps): void {
  api.get("/channels/telegram", async (request: FastifyRequest): Promise<TelegramChannelView> => {
    requirePrincipal(deps, request);
    return telegramOf(deps).view();
  });

  api.put("/channels/telegram", async (request: FastifyRequest): Promise<TelegramChannelView> => {
    requirePrincipal(deps, request);
    const before = telegramOf(deps).view().botId;
    const update = parseUpdate(request.body, deps);
    const connecting = update.token !== undefined && update.token.trim() !== "";
    const view = await telegramOf(deps).update(withDefaultBot(update, connecting, before, deps));
    await refreshBoundBots(deps, before, view.botId);
    return view;
  });

  api.get("/channels/feishu", async (request: FastifyRequest): Promise<FeishuChannelView> => {
    requirePrincipal(deps, request);
    return feishuOf(deps).view();
  });

  api.put("/channels/feishu", async (request: FastifyRequest): Promise<FeishuChannelView> => {
    requirePrincipal(deps, request);
    const before = feishuOf(deps).view().botId;
    const update = parseFeishuUpdate(request.body, deps);
    const connecting = typeof update.appId === "string" && update.appId.trim() !== "";
    const view = await feishuOf(deps).update(withDefaultBot(update, connecting, before, deps));
    await refreshBoundBots(deps, before, view.botId);
    return view;
  });
}
