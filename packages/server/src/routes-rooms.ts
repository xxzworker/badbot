import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  CreateRoomRequest,
  RoomConfigView,
  UpdateRoomRequest,
} from "@pibot/protocol";
import type { RoomHostLike } from "./contracts.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import type { HttpDeps } from "./http-deps.js";

export type RequirePrincipal = (deps: HttpDeps, request: FastifyRequest) => unknown;

const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function roomsOf(deps: HttpDeps): RoomHostLike {
  if (deps.rooms === undefined) {
    throw new HttpError(503, "unavailable", "群聊未配置");
  }
  return deps.rooms;
}

function asBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  }
  return body;
}

function stringFields(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const fields: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") fields[key] = entry;
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** Map a RoomError-shaped throw from core into an HttpError. */
export function httpErrorFromRoom(error: unknown): HttpError | undefined {
  if (error instanceof HttpError) return error;
  if (typeof error !== "object" || error === null || !("code" in error) || !("message" in error)) {
    return undefined;
  }
  const code = (error as { code: unknown }).code;
  const message = (error as { message: unknown }).message;
  if (typeof code !== "string" || typeof message !== "string") return undefined;
  const fields = stringFields((error as { fields?: unknown }).fields);
  if (code === "not_found") return new HttpError(404, code, message, fields);
  if (code === "conflict" || code === "unusable") return new HttpError(409, code, message, fields);
  if (code === "validation") return new HttpError(400, code, message, fields);
  return new HttpError(500, code, message, fields);
}

export function rethrowRoom(error: unknown): never {
  const mapped = httpErrorFromRoom(error);
  if (mapped !== undefined) throw mapped;
  throw error;
}

export function roomFailure(error: unknown): { code: string; message: string } {
  const mapped = httpErrorFromRoom(error);
  if (mapped !== undefined && mapped.statusCode < 500) return { code: mapped.code, message: mapped.message };
  return { code: "internal", message: "服务器内部错误" };
}

function parseMemberIds(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new HttpError(400, "validation", "请选择 2 到 8 个成员", { [field]: "请选择 2 到 8 个成员" });
  }
  return value;
}

function parseAvatar(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "validation", "头像无效", { avatar: "头像无效" });
  }
  return value;
}

function parseCreate(body: Record<string, unknown>): CreateRoomRequest {
  const id = stringField(body, "id");
  const name = stringField(body, "name")?.trim();
  if (id === undefined || !ROOM_ID_RE.test(id)) {
    throw new HttpError(400, "validation", "群聊 id 需为 1–32 位小写字母、数字或短横线", {
      id: "群聊 id 需为 1–32 位小写字母、数字或短横线",
    });
  }
  if (name === undefined || name === "") {
    throw new HttpError(400, "validation", "请填写名称", { name: "请填写名称" });
  }
  const memberIds = parseMemberIds(body["memberIds"], "memberIds");
  const adminId = stringField(body, "adminId");
  if (adminId === undefined || adminId === "") {
    throw new HttpError(400, "validation", "请选择管理员", { adminId: "请选择管理员" });
  }
  const request: CreateRoomRequest = { id, name, memberIds, adminId };
  const avatar = parseAvatar(body["avatar"]);
  if (avatar !== undefined) request.avatar = avatar;
  const topic = stringField(body, "topic");
  if (topic !== undefined) request.topic = topic;
  return request;
}

function parsePatch(body: Record<string, unknown>): UpdateRoomRequest {
  const patch: UpdateRoomRequest = {};
  if (body["name"] !== undefined) {
    const name = stringField(body, "name")?.trim();
    if (name === undefined || name === "") {
      throw new HttpError(400, "validation", "请填写名称", { name: "请填写名称" });
    }
    patch.name = name;
  }
  if (body["memberIds"] !== undefined) {
    patch.memberIds = parseMemberIds(body["memberIds"], "memberIds");
  }
  if (body["adminId"] !== undefined) {
    const adminId = stringField(body, "adminId");
    if (adminId === undefined || adminId === "") {
      throw new HttpError(400, "validation", "请选择管理员", { adminId: "请选择管理员" });
    }
    patch.adminId = adminId;
  }
  if (body["topic"] !== undefined) {
    const topic = stringField(body, "topic");
    if (topic === undefined) {
      throw new HttpError(400, "validation", "主题无效", { topic: "主题无效" });
    }
    patch.topic = topic;
  }
  if (body["avatar"] !== undefined) {
    const avatar = parseAvatar(body["avatar"]);
    if (avatar !== undefined) patch.avatar = avatar;
  }
  return patch;
}

/**
 * GET/POST /rooms, PATCH/DELETE /rooms/:id, POST /rooms/:id/reset.
 * Call from registerHttpRoutes inside the API_BASE plugin (no extra prefix).
 */
export function registerRoomRoutes(
  api: FastifyInstance,
  deps: HttpDeps,
  requirePrincipal: RequirePrincipal,
): void {
  api.get("/rooms", async (request) => {
    requirePrincipal(deps, request);
    const rooms = roomsOf(deps).listConfigs();
    const result: { rooms: RoomConfigView[] } = { rooms };
    return result;
  });

  api.post("/rooms", async (request, reply) => {
    requirePrincipal(deps, request);
    const host = roomsOf(deps);
    try {
      const created = host.create(parseCreate(asBody(request.body)));
      return reply.code(201).send(created);
    } catch (error) {
      rethrowRoom(error);
    }
  });

  api.patch("/rooms/:id", async (request) => {
    requirePrincipal(deps, request);
    const host = roomsOf(deps);
    const id = (request.params as { id: string }).id;
    try {
      return host.update(id, parsePatch(asBody(request.body)));
    } catch (error) {
      rethrowRoom(error);
    }
  });

  api.delete("/rooms/:id", async (request, reply) => {
    requirePrincipal(deps, request);
    const host = roomsOf(deps);
    const id = (request.params as { id: string }).id;
    try {
      await host.delete(id);
      return reply.code(204).send();
    } catch (error) {
      rethrowRoom(error);
    }
  });

  api.post("/rooms/:id/reset", async (request, reply) => {
    requirePrincipal(deps, request);
    const host = roomsOf(deps);
    const id = (request.params as { id: string }).id;
    try {
      await host.reset(id);
      return reply.code(204).send();
    } catch (error) {
      rethrowRoom(error);
    }
  });
}
