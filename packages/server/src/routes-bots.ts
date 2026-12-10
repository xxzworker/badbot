import type { HistoryCursor } from "@pibot/protocol";
import type { FastifyInstance } from "fastify";
import type { HttpDeps } from "./http-deps.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import { archiveBotSession, applyPersonaChange, asRecord, enabledModels, newBotModel, parseBusyMode, parseBotThinkingLevel, parseCapabilities, parseContextBudgetTokens, parseQuietHours, toBotView, CAPABILITY_KEYS, validateMachineBinding, resetBotConversation } from "./http-parse.js";
import { requirePrincipal } from "./auth-http.js";
import type { AppStoreLike } from "./contracts.js";
import { rethrowRoom } from "./routes-rooms.js";
import { BOT_ID_RE, createPersistedBot } from "./bot-creation.js";

export function registerBotRoutes(api: FastifyInstance, deps: HttpDeps): void {
api.get("/bots", async (request) => {
  requirePrincipal(deps, request);
  deps.store.bots.seedDefault?.(deps.now());
  return { bots: deps.store.bots.list() };
});

api.post("/bots", async (request, reply) => {
  requirePrincipal(deps, request);
  const body = asRecord(request.body);
  const id = stringField(body, "id");
  const name = stringField(body, "name")?.trim();
  const model = stringField(body, "model");
  if (id === undefined || !BOT_ID_RE.test(id)) {
    throw new HttpError(400, "validation", "机器人 id 需为 1–32 位小写字母、数字或短横线", {
      id: "机器人 id 需为 1–32 位小写字母、数字或短横线",
    });
  }
  if (name === undefined || name === "") {
    throw new HttpError(400, "validation", "请填写名称", { name: "请填写名称" });
  }
  const avatar = body["avatar"];
  if (avatar !== undefined && avatar !== null && typeof avatar !== "string") {
    throw new HttpError(400, "validation", "头像无效", { avatar: "头像无效" });
  }
  const machineValue = body["machine"];
  if (machineValue !== undefined && machineValue !== null && typeof machineValue !== "string") {
    throw new HttpError(400, "bad_request", "工作电脑无效");
  }
  const bot = await createPersistedBot(
    {
      store: deps.store,
      now: deps.now,
      defaultModel: () => newBotModel(deps),
      validateModel: (model) => {
        if (!enabledModels(deps).some((option) => option.id === model)) {
          throw new HttpError(400, "validation", "模型无效", { model: "请选择已启用的模型" });
        }
      },
      validateMachine: (machineId) => validateMachineBinding(deps, machineId),
      getRuntime: (botId) => deps.pool.get(botId),
      broadcast: deps.broadcast,
    },
    {
      id,
      name,
      avatar: avatar === undefined ? null : avatar,
      persona: stringField(body, "persona") ?? "",
      ...(model === undefined ? {} : { model }),
      contextBudgetTokens: parseContextBudgetTokens(body["contextBudgetTokens"]),
      thinkingLevel: parseBotThinkingLevel(body["thinkingLevel"]),
      busyMode: parseBusyMode(body["busyMode"], "steer"),
      quietHours: parseQuietHours(body["quietHours"]),
      capabilities: parseCapabilities(body["capabilities"]) ?? {},
      machine: machineValue === undefined ? null : machineValue,
    },
  );
  return reply.code(201).send(bot);
});

api.patch("/bots/:id", async (request) => {
  requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  const existing = deps.store.bots.get(id);
  if (existing === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${id}`);
  }
  const body = asRecord(request.body);
  const patch: Parameters<AppStoreLike["bots"]["update"]>[1] = { updatedAt: deps.now() };
  let modelChanged = false;
  let personaChanged = false;
  let nameChanged = false;
  let capabilitiesChanged = false;
  let machineChanged = false;
  let contextBudgetChanged = false;
  if (body["name"] !== undefined) {
    const name = stringField(body, "name")?.trim();
    if (name === undefined || name === "") {
      throw new HttpError(400, "validation", "请填写名称", { name: "请填写名称" });
    }
    patch.name = name;
    nameChanged = name !== existing.name;
  }
  if (body["avatar"] !== undefined) {
    const avatar = body["avatar"];
    if (avatar !== null && typeof avatar !== "string") {
      throw new HttpError(400, "validation", "头像无效");
    }
    patch.avatar = avatar;
  }
  if (body["persona"] !== undefined) {
    const persona = stringField(body, "persona");
    if (persona === undefined) throw new HttpError(400, "validation", "人设无效");
    patch.persona = persona;
    personaChanged = persona !== existing.persona;
  }
  if (body["model"] !== undefined) {
    const model = stringField(body, "model");
    if (model === undefined || model === "") {
      throw new HttpError(400, "validation", "模型无效", { model: "模型无效" });
    }
    patch.model = model;
    modelChanged = model !== existing.model;
    if (modelChanged && !enabledModels(deps).some((option) => option.id === model)) {
      throw new HttpError(400, "validation", "模型无效", { model: "请选择已启用的模型" });
    }
  }
  if (body["contextBudgetTokens"] !== undefined) {
    const contextBudgetTokens = parseContextBudgetTokens(body["contextBudgetTokens"]);
    patch.contextBudgetTokens = contextBudgetTokens;
    contextBudgetChanged = contextBudgetTokens !== (existing.contextBudgetTokens ?? null);
  }
  if (body["thinkingLevel"] !== undefined) {
    const thinkingLevel = parseBotThinkingLevel(body["thinkingLevel"]);
    patch.thinkingLevel = thinkingLevel;
  }
  if (body["busyMode"] !== undefined) {
    patch.busyMode = parseBusyMode(body["busyMode"], existing.busyMode);
  }
  if (body["quietHours"] !== undefined) {
    patch.quietHours = parseQuietHours(body["quietHours"]);
  }
  if (body["machine"] !== undefined) {
    const machineValue = body["machine"];
    if (machineValue !== null && typeof machineValue !== "string") throw new HttpError(400, "bad_request", "工作电脑无效");
    if (typeof machineValue === "string") await validateMachineBinding(deps, machineValue);
    patch.machine = machineValue;
    machineChanged = machineValue !== existing.machine;
  }
  const capabilities = parseCapabilities(body["capabilities"]);
  if (capabilities !== undefined) {
    const merged = { ...existing.capabilities, ...capabilities };
    capabilitiesChanged = CAPABILITY_KEYS.some((key) => merged[key] !== existing.capabilities[key]);
    patch.capabilities = merged;
  }
  const bot = deps.store.bots.update(id, patch);
  if (bot === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${id}`);
  }
  const runtime = deps.pool.get(id);
  if (modelChanged && runtime?.session.setModel !== undefined) {
    await runtime.session.setModel(bot.model);
  }
  // Tool sets and context windows are fixed per session; thinking is refreshed at each turn boundary.
  if (personaChanged || nameChanged || capabilitiesChanged || machineChanged || contextBudgetChanged) {
    await applyPersonaChange(deps, id);
  }
  deps.broadcast({ type: "bot.update", bot: toBotView(bot, deps.pool.get(id)) });
  return bot;
});

api.delete("/bots/:id", async (request, reply) => {
  requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  const existing = deps.store.bots.get(id);
  if (existing === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${id}`);
  }
  if (deps.store.bots.count() <= 1) {
    throw new HttpError(409, "conflict", "不能删除最后一个机器人");
  }
  if (deps.rooms !== undefined) {
    try {
      deps.rooms.assertBotDeletable(id);
    } catch (error) {
      rethrowRoom(error);
    }
  }
  const runtime = deps.pool.get(id);
  if (runtime?.busyState().running === true) {
    throw new HttpError(409, "conflict", "机器人正在运行，无法删除");
  }
  if (runtime !== undefined) {
    await deps.pool.dispose(id);
  }
  archiveBotSession(deps.dataDir, id, deps.now());
  deps.store.bots.delete(id);
  if (deps.rooms !== undefined) {
    await deps.rooms.removeBot(id);
  }
  deps.broadcast({ type: "bot.removed", botId: id });
  return reply.code(204).send();
});

api.post("/bots/:id/reset", async (request, reply) => {
  requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  await resetBotConversation(deps, id);
  return reply.code(204).send();
});

api.get("/bots/:id/export", async (request, reply) => {
  requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  const bot = deps.store.bots.get(id);
  if (bot === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${id}`);
  }
  const lines = [`# ${bot.name}`, ""];
  let before: HistoryCursor | undefined;
  for (;;) {
    const page = deps.readHistory({
      botId: id,
      dataDir: deps.dataDir,
      limit: 200,
      ...(before !== undefined ? { before } : {}),
    });
    const chunk: string[] = [];
    for (const message of page.messages) {
      const role = message.role === "user" ? "用户" : message.role === "assistant" ? "助手" : "系统";
      chunk.push(`## ${role}`, "", message.text, "");
    }
    lines.splice(2, 0, ...chunk);
    if (!page.hasMore || page.messages.length === 0) break;
    const oldest = page.messages[0];
    if (oldest === undefined) break;
    before = { createdAt: oldest.createdAt, id: oldest.id };
  }
  const markdown = lines.join("\n");
  return reply
    .header("content-disposition", `attachment; filename="bot-${id}.md"`)
    .type("text/markdown; charset=utf-8")
    .send(markdown);
});

api.get("/bots/:id/jobs", async (request) => {
  requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  if (deps.store.bots.get(id) === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${id}`);
  }
  return { jobs: deps.jobRuntime?.list(id) ?? [] };
});

api.get("/jobs/:id/log", async (request, reply) => {
  requirePrincipal(deps, request);
  if (deps.jobRuntime === undefined) {
    throw new HttpError(404, "not_found", "任务不存在");
  }
  const id = (request.params as { id: string }).id;
  if (deps.jobRuntime.get(id) === undefined) {
    throw new HttpError(404, "not_found", "任务不存在");
  }
  const query = isRecord(request.query) ? request.query : {};
  const rawTail = query["tail"];
  const tail = typeof rawTail === "string" ? Number.parseInt(rawTail, 10) : typeof rawTail === "number" ? rawTail : 200;
  return reply.type("text/plain; charset=utf-8").send(await deps.jobRuntime.log(id, tail));
});

}
