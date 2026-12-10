import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  CreateWakeupRequest,
  UpdateWakeupRequest,
  WakeupListResult,
  WakeupView,
} from "@pibot/protocol";
import { HttpError, isRecord, stringField } from "./errors.js";
import { requirePrincipal } from "./auth-http.js";
import type { WakeupService } from "./contracts.js";
import type { HttpDeps } from "./http-deps.js";

function asBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  }
  return body;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, "validation", `${key} 必须是字符串`, { [key]: "格式无效" });
  }
  return value;
}

function optionalNullableString(
  body: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (body[key] === null) return null;
  return optionalString(body, key);
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(400, "validation", `${key} 必须是布尔值`, { [key]: "格式无效" });
  }
  return value;
}

function requireWakeupService(deps: HttpDeps) {
  if (deps.wakeups === undefined) {
    throw new HttpError(503, "unavailable", "定时任务未配置");
  }
  return deps.wakeups;
}

/**
 * One owner, several bots: a wakeup id alone must not reach across bots, so PATCH and
 * DELETE only touch a wakeup that the bot in the path actually lists.
 */
async function requireOwnedWakeup(deps: HttpDeps, botId: string, wakeupId: string): Promise<WakeupService> {
  const wakeups = requireWakeupService(deps);
  const listed = await wakeups.list(botId);
  if (!listed.some((wakeup) => wakeup.id === wakeupId)) {
    throw new HttpError(404, "not_found", "没有这条定时任务");
  }
  return wakeups;
}

async function broadcastWakeups(deps: HttpDeps, botId: string): Promise<WakeupView[]> {
  const wakeups = await requireWakeupService(deps).list(botId);
  deps.broadcast({ type: "wakeup.update", botId, wakeups });
  return wakeups;
}

export async function registerWakeupRoutes(api: FastifyInstance, deps: HttpDeps): Promise<void> {
  api.get("/bots/:id/wakeups", async (request: FastifyRequest) => {
    requirePrincipal(deps, request);
    const id = (request.params as { id: string }).id;
    if (deps.store.bots.get(id) === undefined) {
      throw new HttpError(404, "not_found", `未找到机器人：${id}`);
    }
    const wakeups = deps.wakeups !== undefined ? await deps.wakeups.list(id) : [];
    const body: WakeupListResult = { wakeups };
    return body;
  });

  api.post("/bots/:id/wakeups", async (request: FastifyRequest, reply) => {
    requirePrincipal(deps, request);
    const id = (request.params as { id: string }).id;
    if (deps.store.bots.get(id) === undefined) {
      throw new HttpError(404, "not_found", `未找到机器人：${id}`);
    }
    const body = asBody(request.body);
    const note = stringField(body, "note");
    if (note === undefined || note.trim() === "") {
      throw new HttpError(400, "validation", "note 不能为空", { note: "请填写提示词" });
    }
    const at = optionalString(body, "at")?.trim();
    const inText = optionalString(body, "in")?.trim();
    if (at !== undefined && at !== "" && inText !== undefined && inText !== "") {
      throw new HttpError(400, "validation", "at 和 in 只能给一个");
    }
    const every = optionalString(body, "every")?.trim();
    const days = optionalString(body, "days")?.trim();
    const paused = optionalBoolean(body, "paused");
    const name = optionalString(body, "name")?.trim();

    const input: CreateWakeupRequest = { note };
    if (at !== undefined && at !== "") input.at = at;
    if (inText !== undefined && inText !== "") input.in = inText;
    if (every !== undefined && every !== "") input.every = every;
    if (days !== undefined && days !== "") input.days = days;
    if (paused !== undefined) input.paused = paused;
    if (name !== undefined && name !== "") input.name = name;

    const wakeup = await requireWakeupService(deps).create(id, input);
    await broadcastWakeups(deps, id);
    return reply.code(201).send(wakeup);
  });

  api.patch("/bots/:id/wakeups/:wakeupId", async (request: FastifyRequest) => {
    requirePrincipal(deps, request);
    const params = request.params as { id: string; wakeupId: string };
    if (deps.store.bots.get(params.id) === undefined) {
      throw new HttpError(404, "not_found", `未找到机器人：${params.id}`);
    }
    const body = asBody(request.body);
    const note = optionalString(body, "note");
    const at = optionalString(body, "at")?.trim();
    const inText = optionalString(body, "in")?.trim();
    const every = optionalNullableString(body, "every");
    const days = optionalNullableString(body, "days");
    const paused = optionalBoolean(body, "paused");
    const name = optionalString(body, "name");
    if (
      note === undefined &&
      (at === undefined || at === "") &&
      (inText === undefined || inText === "") &&
      every === undefined &&
      days === undefined &&
      paused === undefined &&
      name === undefined
    ) {
      throw new HttpError(400, "validation", "没有要修改的内容");
    }
    if (at !== undefined && at !== "" && inText !== undefined && inText !== "") {
      throw new HttpError(400, "validation", "at 和 in 只能给一个");
    }

    const patch: UpdateWakeupRequest = {};
    if (note !== undefined) patch.note = note;
    if (at !== undefined && at !== "") patch.at = at;
    if (inText !== undefined && inText !== "") patch.in = inText;
    if (every !== undefined) patch.every = every === null || every.trim() === "" ? null : every;
    if (days !== undefined) patch.days = days === null || days.trim() === "" ? null : days;
    if (paused !== undefined) patch.paused = paused;
    if (name !== undefined) patch.name = name;

    // Body shape first (400), then ownership (404): a malformed patch names no resource yet.
    const wakeups = await requireOwnedWakeup(deps, params.id, params.wakeupId);
    const wakeup = await wakeups.update(params.id, params.wakeupId, patch);
    if (wakeup === undefined) {
      throw new HttpError(404, "not_found", "没有这条待处理的定时任务");
    }
    await broadcastWakeups(deps, params.id);
    return wakeup;
  });

  api.post("/bots/:id/wakeups/:wakeupId/test", async (request: FastifyRequest) => {
    requirePrincipal(deps, request);
    const params = request.params as { id: string; wakeupId: string };
    if (deps.store.bots.get(params.id) === undefined) {
      throw new HttpError(404, "not_found", `未找到机器人：${params.id}`);
    }
    return requireWakeupService(deps).test(params.id, params.wakeupId);
  });

  api.delete("/bots/:id/wakeups/:wakeupId", async (request: FastifyRequest, reply) => {
    requirePrincipal(deps, request);
    const params = request.params as { id: string; wakeupId: string };
    if (deps.store.bots.get(params.id) === undefined) {
      throw new HttpError(404, "not_found", `未找到机器人：${params.id}`);
    }
    const wakeups = await requireOwnedWakeup(deps, params.id, params.wakeupId);
    const ok = await wakeups.cancel(params.id, params.wakeupId);
    if (!ok) {
      throw new HttpError(404, "not_found", "没有这条定时任务");
    }
    await broadcastWakeups(deps, params.id);
    return reply.code(204).send();
  });
}
