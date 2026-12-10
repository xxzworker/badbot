import type { FastifyInstance } from "fastify";
import { BAILIAN_PROVIDER_ID, probeChatProvider, TRANSCRIBE_MAX_BYTES } from "@pibot/core";
import { APPROVAL_MODES, MAX_VIDEO_UPLOAD_BYTES, isModelEnabled, isThinkingLevel } from "@pibot/protocol";
import { join } from "node:path";
import type { HttpDeps } from "./routes.js";
import { HttpError, isRecord, numberField, stringField } from "./errors.js";
import { chatProviderIds, providerIds, providerMeta } from "./providers.js";
import { providerModelInfoOf } from "./http-parse.js";
import { refreshSessionCookie } from "./auth-http.js";

const DAILY_BACKUP_AGE_MS = 23 * 60 * 60 * 1000;

export function registerSettingsLifecycle(app: FastifyInstance, deps: HttpDeps): void {
  app.addHook("onSend", async (request, reply) => refreshSessionCookie(request, reply, deps.now()));
  // Daily backup: an hourly look is enough, and a missed day (server off) catches up at start.
  const backup = deps.backup;
  if (backup !== undefined) {
    const tick = () => {
      if (!dailyBackupOn(deps.store)) return;
      const newest = listBackups(deps.dataDir)[0];
      if (newest !== undefined && deps.now() - newest.createdAt < DAILY_BACKUP_AGE_MS) return;
      try {
        createBackup(deps, backup);
      } catch (error) {
        app.log.warn({ err: error instanceof Error ? error.message : String(error) }, "daily backup failed");
      }
    };
    const timer = setInterval(tick, 60 * 60 * 1000);
    timer.unref();
    let first: NodeJS.Timeout | undefined;
    // A missed day catches up a minute after start, never before the server listens.
    app.addHook("onReady", async () => {
      first = setTimeout(tick, 60_000);
      first.unref();
    });
    app.addHook("onClose", async () => {
      clearInterval(timer);
      clearTimeout(first);
    });
  }
  let lastSessionCleanupAt = deps.now();
  deps.store.sessions.deleteExpired?.(lastSessionCleanupAt);

  const cleanupExpiredSessions = (): void => {
    const now = deps.now();
    if (now - lastSessionCleanupAt < 60 * 60 * 1000) return;
    deps.store.sessions.deleteExpired?.(now);
    lastSessionCleanupAt = now;
  };
  app.addHook("onRequest", async () => cleanupExpiredSessions());

  // Fastify's default 1 MiB body limit would reject most phone photos; allow the
  // largest documented upload (a video) plus room for multipart framing.
  app.addContentTypeParser(
    "multipart/form-data",
    { parseAs: "buffer", bodyLimit: Math.max(MAX_VIDEO_UPLOAD_BYTES, TRANSCRIBE_MAX_BYTES) + 64 * 1024 },
    (_request, body, done) => {
      done(null, body);
    },
  );


}
import { asRecord, applyPersonaChange, dataInfo, effectiveDefaultModel, enabledModels, parseContextBudgetTokens, providerExtras, providerIdOf, promoteBotsAfterKeySave, revokeBotsAfterKeyClear, readModelSettings, readSecurity, readTimezone, toBotView, toProviderView, requirePrincipal, dailyBackupOn, listBackups, createBackup, testProvider, SETTINGS_BACKUP, SETTINGS_SECURITY, SETTINGS_MODELS, SETTINGS_TIMEZONE, SYSTEM_TIMEZONE, isValidTimezone } from "./routes.js";

export function registerSettingsRoutes(api: FastifyInstance, deps: HttpDeps): void {
api.get("/settings", async (request) => {
  requirePrincipal(deps, request);
  return {
    providers: providerIds().map((id) => toProviderView(id, deps)),
    security: readSecurity(deps.store),
    data: {
      ...dataInfo(deps.dataDir, deps.workspaceDir ?? join(deps.dataDir, "workspace")),
      dailyBackup: dailyBackupOn(deps.store),
      ...(deps.version !== undefined ? { version: deps.version } : {}),
    },
    savedSecrets: deps.secrets.listSiteSecrets(),
  };
});

api.delete("/settings/secrets/:name", async (request, reply) => {
  requirePrincipal(deps, request);
  const name = (request.params as { name: string }).name;
  if (!deps.secrets.forgetSiteSecret(name)) throw new HttpError(404, "not_found", "没有这个密钥");
  return reply.code(204).send();
});

api.put("/settings/providers/:id", async (request) => {
  requirePrincipal(deps, request);
  const id = providerIdOf((request.params as { id: string }).id);
  const body = asRecord(request.body);
  let configurationChanged = false;
  if ("apiKey" in body) {
    if (deps.secrets.isFromEnv(id)) {
      throw new HttpError(400, "validation", "密钥来自环境变量，无法在此修改", {
        apiKey: "密钥来自环境变量，无法在此修改",
      });
    }
    const apiKey = body["apiKey"];
    if (apiKey !== null && (typeof apiKey !== "string" || apiKey.trim() === "")) {
      throw new HttpError(400, "validation", "密钥无效", { apiKey: "密钥无效" });
    }
  }
  const extras = providerExtras(deps.store, id);
  if (typeof body["baseUrl"] === "string") {
    extras.baseUrl = body["baseUrl"];
    configurationChanged = true;
  }
  if (typeof body["model"] === "string") {
    extras.model = body["model"];
    configurationChanged = true;
  }
  if ("modelInfo" in body) {
    if (body["modelInfo"] === null) {
      delete extras.modelInfo;
    } else {
      const modelInfo = providerModelInfoOf(body["modelInfo"]);
      if (modelInfo === undefined) throw new HttpError(400, "validation", "模型能力信息无效", { modelInfo: "模型能力信息无效" });
      extras.modelInfo = modelInfo;
    }
    configurationChanged = true;
  }
  const engine = body["engine"];
  if (engine === "tavily" || engine === "brave" || engine === "searxng") extras.engine = engine;
  if ("apiKey" in body) {
    const apiKey = body["apiKey"];
    if (apiKey === null || typeof apiKey === "string") {
      deps.secrets.setApiKey(id, apiKey);
      if (apiKey === null) await revokeBotsAfterKeyClear(deps, id);
      else configurationChanged = true;
    }
  }
  deps.store.settings.set(`provider:${id}`, extras);
  if (configurationChanged) await promoteBotsAfterKeySave(deps, id);
  return toProviderView(id, deps);
});

api.post("/settings/providers/:id/test", async (request) => {
  requirePrincipal(deps, request);
  const id = providerIdOf((request.params as { id: string }).id);
  // unsaved values from the dialog win, so a key can be tried before it is stored
  const body = isRecord(request.body) ? request.body : {};
  const extras = providerExtras(deps.store, id);
  const draftKey = stringField(body, "apiKey")?.trim();
  const draftBaseUrl = stringField(body, "baseUrl")?.trim();
  if (draftBaseUrl !== undefined && draftBaseUrl !== "") extras.baseUrl = draftBaseUrl;
  const apiKey = draftKey !== undefined && draftKey !== "" ? draftKey : deps.secrets.getApiKey(id);
  const meta = providerMeta(id);
  if (id === BAILIAN_PROVIDER_ID && extras.baseUrl?.trim() !== "") {
    return testProvider(id, { ...(apiKey !== undefined ? { apiKey } : {}), ...extras }, deps.fetchFn);
  }
  // Chat providers go through pi: it knows their auth, base URL and wire API, so one tiny
  // completion proves the key instead of a per-provider URL table pibot would have to maintain.
  if (meta.kind === "chat" && id !== "custom") {
    if (apiKey === undefined) return { ok: false, message: "未配置 API 密钥" };
    const model = stringField(body, "model")?.trim();
    return probeChatProvider({
      providerId: id,
      apiKey,
      ...(model !== undefined && model !== "" ? { modelId: model } : meta.defaultModel !== undefined ? { modelId: meta.defaultModel } : {}),
    });
  }
  if (id === "custom") {
    const modelWasDrafted = "model" in body;
    const model = modelWasDrafted ? stringField(body, "model")?.trim() ?? "" : extras.model?.trim() ?? "";
    const baseUrl = extras.baseUrl?.trim() ?? "";
    if (model !== "" && baseUrl !== "") {
      return probeChatProvider({
        providerId: "custom",
        ...(apiKey !== undefined ? { apiKey } : {}),
        baseUrl,
        modelId: model,
      });
    }
  }
  return testProvider(id, { ...(apiKey !== undefined ? { apiKey } : {}), ...extras }, deps.fetchFn);
});

api.post("/settings/backup", async (request) => {
  requirePrincipal(deps, request);
  if (deps.backup === undefined) throw new HttpError(404, "not_found", "这个服务不支持在线备份");
  return createBackup(deps, deps.backup);
});

api.put("/settings/backup", async (request) => {
  requirePrincipal(deps, request);
  const daily = asRecord(request.body)["daily"];
  if (typeof daily !== "boolean") throw new HttpError(400, "validation", "daily 需要是 true 或 false");
  deps.store.settings.set(SETTINGS_BACKUP, { daily });
  return { daily };
});

api.put("/settings/security", async (request) => {
  requirePrincipal(deps, request);
  const body = asRecord(request.body);
  const current = readSecurity(deps.store);
  if (body["approvalMode"] !== undefined) {
    const mode = APPROVAL_MODES.find((entry) => entry === body["approvalMode"]);
    if (mode === undefined) throw new HttpError(400, "validation", "审批方式无效");
    current.approvalMode = mode;
  }
  if (body["dangerousCommands"] !== undefined) {
    if (
      !Array.isArray(body["dangerousCommands"]) ||
      !body["dangerousCommands"].every((entry) => typeof entry === "string")
    ) {
      throw new HttpError(400, "validation", "危险命令列表无效");
    }
    current.dangerousCommands = body["dangerousCommands"];
  }
  if (body["approvalTimeoutSec"] !== undefined) {
    const timeout = numberField(body, "approvalTimeoutSec");
    if (timeout === undefined || timeout < 30 || timeout > 3600) {
      throw new HttpError(400, "validation", "审批超时需在 30 到 3600 秒之间", {
        approvalTimeoutSec: "审批超时需在 30 到 3600 秒之间",
      });
    }
    current.approvalTimeoutSec = Math.trunc(timeout);
  }
  if (body["unattendedDailyRuns"] !== undefined) {
    const runs = numberField(body, "unattendedDailyRuns");
    if (runs === undefined || runs < 1 || runs > 1000) {
      throw new HttpError(400, "validation", "每日自动运行次数需在 1 到 1000 之间", {
        unattendedDailyRuns: "每日自动运行次数需在 1 到 1000 之间",
      });
    }
    current.unattendedDailyRuns = Math.trunc(runs);
  }
  deps.store.settings.set(SETTINGS_SECURITY, current);
  return current;
});

api.get("/settings/timezone", async (request) => {
  requirePrincipal(deps, request);
  return readTimezone(deps.store);
});

api.put("/settings/timezone", async (request) => {
  requirePrincipal(deps, request);
  const timezone = asRecord(request.body)["timezone"];
  if (timezone === null) {
    deps.store.settings.set(SETTINGS_TIMEZONE, null);
    process.env["TZ"] = SYSTEM_TIMEZONE;
  } else if (typeof timezone === "string" && isValidTimezone(timezone)) {
    deps.store.settings.set(SETTINGS_TIMEZONE, timezone);
    process.env["TZ"] = timezone;
  } else {
    throw new HttpError(400, "validation", "时区无效", { timezone: "请使用 Asia/Shanghai 这样的时区名" });
  }
  return readTimezone(deps.store);
});

api.get("/models", async (request) => {
  requirePrincipal(deps, request);
  const query = asRecord(request.query);
  return { models: query["all"] === "1" ? deps.listModels() : enabledModels(deps) };
});

api.get("/settings/models", async (request) => {
  requirePrincipal(deps, request);
  return readModelSettings(deps.store);
});

api.put("/settings/models", async (request) => {
  requirePrincipal(deps, request);
  const body = asRecord(request.body);
  const current = readModelSettings(deps.store);
  if (body["fallbackModel"] !== undefined) {
    const fallbackModel = body["fallbackModel"];
    if (fallbackModel !== null && typeof fallbackModel !== "string") {
      throw new HttpError(400, "validation", "备用模型无效", { fallbackModel: "请选择模型" });
    }
    if (typeof fallbackModel === "string") {
      if (!enabledModels(deps).some((model) => model.id === fallbackModel)) {
        throw new HttpError(400, "validation", "备用模型无效", { fallbackModel: "请选择可用模型" });
      }
      current.fallbackModel = fallbackModel;
    } else {
      current.fallbackModel = null;
    }
  }
  if (body["thinkingLevel"] !== undefined) {
    const thinkingLevel = body["thinkingLevel"];
    if (!isThinkingLevel(thinkingLevel)) {
      throw new HttpError(400, "validation", "思考程度无效", { thinkingLevel: "请选择思考程度" });
    }
    current.thinkingLevel = thinkingLevel;
  }
  if (body["subagentThinkingLevel"] !== undefined) {
    const subagentThinkingLevel = body["subagentThinkingLevel"];
    if (!isThinkingLevel(subagentThinkingLevel)) {
      throw new HttpError(400, "validation", "子任务思考程度无效", {
        subagentThinkingLevel: "请选择思考程度",
      });
    }
    current.subagentThinkingLevel = subagentThinkingLevel;
  }
  if (body["contextBudgetTokens"] !== undefined) {
    current.contextBudgetTokens = parseContextBudgetTokens(body["contextBudgetTokens"]);
  }
  if (body["enabledModels"] !== undefined) {
    const patch = body["enabledModels"];
    if (!isRecord(patch)) throw new HttpError(400, "validation", "启用模型无效");
    for (const [provider, ids] of Object.entries(patch)) {
      if (provider !== "custom" && !chatProviderIds().includes(provider)) {
        throw new HttpError(400, "validation", `未知模型供应商：${provider}`);
      }
      const key = provider;
      if (ids === null) {
        delete current.enabledModels[key];
      } else if (Array.isArray(ids) && ids.every((id): id is string => typeof id === "string")) {
        current.enabledModels[key] = [...new Set(ids)];
      } else {
        throw new HttpError(400, "validation", "启用模型无效");
      }
    }
  }
  const previousDefault = effectiveDefaultModel(deps);
  if (body["defaultModel"] !== undefined) {
    const defaultModel = body["defaultModel"];
    if (defaultModel !== null && typeof defaultModel !== "string") {
      throw new HttpError(400, "validation", "默认模型无效", { defaultModel: "请选择模型" });
    }
    if (typeof defaultModel === "string") {
      const usable = deps.listModels().filter((model) => isModelEnabled(current, model));
      if (!usable.some((model) => model.id === defaultModel)) {
        throw new HttpError(400, "validation", "默认模型无效", { defaultModel: "请选择已启用的模型" });
      }
    }
    current.defaultModel = defaultModel;
  }
  deps.store.settings.set(SETTINGS_MODELS, current);
  // Bots still on the old default follow the new one; a bot set to another model keeps it.
  const nextDefault = effectiveDefaultModel(deps);
  if (nextDefault !== previousDefault) {
    for (const bot of deps.store.bots.list()) {
      if (bot.model !== previousDefault) continue;
      const updated = deps.store.bots.update(bot.id, { model: nextDefault, updatedAt: deps.now() });
      if (updated !== undefined) deps.broadcast({ type: "bot.update", bot: toBotView(updated, deps.pool.get(bot.id)) });
    }
  }
  for (const bot of deps.store.bots.list()) await applyPersonaChange(deps, bot.id);
  return current;
});

}
