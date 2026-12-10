import type { FastifyInstance } from "fastify";
import type { HttpDeps } from "./http-deps.js";
import { requirePrincipal } from "./auth-http.js";
import { asRecord } from "./http-parse.js";
import { HttpError, isRecord, stringField } from "./errors.js";

export function registerPushRoutes(api: FastifyInstance, deps: HttpDeps): void {
api.get("/push/config", async (request) => {
  requirePrincipal(deps, request);
  if (deps.pushService === undefined) throw new HttpError(404, "not_found", "推送服务不可用");
  return deps.pushService.config();
});

api.get("/push/subscriptions", async (request) => {
  requirePrincipal(deps, request);
  if (deps.pushService === undefined) throw new HttpError(404, "not_found", "推送服务不可用");
  return { subscriptions: deps.pushService.list() };
});

api.post("/push/subscriptions", async (request, reply) => {
  requirePrincipal(deps, request);
  if (deps.pushService === undefined) throw new HttpError(404, "not_found", "推送服务不可用");
  const body = asRecord(request.body);
  const endpoint = stringField(body, "endpoint")?.trim();
  const keys = isRecord(body["keys"]) ? body["keys"] : undefined;
  const p256dh = keys === undefined ? undefined : stringField(keys, "p256dh")?.trim();
  const auth = keys === undefined ? undefined : stringField(keys, "auth")?.trim();
  if (endpoint === undefined || endpoint === "" || p256dh === undefined || p256dh === "" || auth === undefined || auth === "") {
    throw new HttpError(400, "validation", "推送订阅无效", { endpoint: "请提供有效的推送订阅" });
  }
  const label = stringField(body, "label")?.trim() || request.headers["user-agent"] || "浏览器";
  deps.pushService.upsert({ endpoint, keys: { p256dh, auth }, label: String(label) }, deps.now());
  return reply.code(204).send();
});

api.delete("/push/subscriptions", async (request, reply) => {
  requirePrincipal(deps, request);
  if (deps.pushService === undefined) throw new HttpError(404, "not_found", "推送服务不可用");
  const endpoint = stringField(asRecord(request.body), "endpoint")?.trim();
  if (endpoint === undefined || endpoint === "") {
    throw new HttpError(400, "validation", "推送订阅无效", { endpoint: "请提供推送地址" });
  }
  deps.pushService.remove(endpoint);
  return reply.code(204).send();
});

api.delete("/push/subscriptions/:id", async (request, reply) => {
  requirePrincipal(deps, request);
  if (deps.pushService === undefined) throw new HttpError(404, "not_found", "推送服务不可用");
  const id = (request.params as { id: string }).id;
  if (!deps.pushService.removeById(id)) throw new HttpError(404, "not_found", "未找到该设备");
  return reply.code(204).send();
});

api.post("/push/test", async (_request, reply) => {
  requirePrincipal(deps, _request);
  if (deps.pushService === undefined) throw new HttpError(404, "not_found", "推送服务不可用");
  await deps.pushService.sendTest();
  return reply.code(204).send();
});

}
