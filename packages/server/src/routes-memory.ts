import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  MEMORY_ENTRY_MAX_CHARS,
  type CreateMemoryRequest,
  type MemoryListResult,
  type MemoryScope,
  type MemoryView,
  type NoteBody,
  type SearchResult,
} from "@pibot/protocol";
import { deleteNoteBody, memoryChars, readNoteBody, withNoteBodies, writeNoteBody } from "@pibot/core";
import type { AppStoreLike, MemoriesRepoLike, SearchIndexLike } from "./contracts.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import { applyPersonaChange } from "./http-parse.js";
import type { HttpDeps } from "./http-deps.js";

export type RequirePrincipal = (deps: HttpDeps, request: FastifyRequest) => unknown;

export async function refreshMemorySessions(
  deps: HttpDeps,
  scope: MemoryScope,
  botId?: string | null,
): Promise<void> {
  if (scope === "bot") {
    if (botId !== undefined && botId !== null && botId !== "") {
      await applyPersonaChange(deps, botId);
    }
    return;
  }
  const poolIds = deps.pool.ids?.();
  const botIds = poolIds !== undefined ? [...poolIds] : deps.store.bots.list().map((b) => b.id);
  for (const id of botIds) {
    await applyPersonaChange(deps, id);
  }
}

function memoriesOf(store: AppStoreLike): MemoriesRepoLike {
  const repo = store.memories;
  if (repo === undefined) {
    throw new HttpError(503, "unavailable", "记忆存储未配置");
  }
  return repo;
}

function searchOf(store: AppStoreLike): SearchIndexLike {
  const index = store.search;
  if (index === undefined) {
    throw new HttpError(503, "unavailable", "搜索索引未配置");
  }
  return index;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return fallback;
}

function mapWriteError(error: unknown): never {
  const code = errorCode(error);
  const message = errorMessage(error, "记忆写入失败");
  if (code === "memory_full") {
    throw new HttpError(409, "memory_full", message);
  }
  if (code === "validation") {
    throw new HttpError(400, "validation", message, { text: message });
  }
  throw error;
}

function parseScope(value: unknown): MemoryScope {
  if (value === "user" || value === "bot") return value;
  throw new HttpError(400, "validation", "scope 只能是 user 或 bot", { scope: "请选择 user 或 bot" });
}

function asBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  }
  return body;
}

function parseLimit(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseChatScope(raw: unknown): { botId: string } | { roomId: string } | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(400, "validation", "搜索范围无效");
  }
  if (raw.startsWith("bot:") && raw.length > 4) {
    return { botId: raw.slice(4) };
  }
  if (raw.startsWith("room:") && raw.length > 5) {
    return { roomId: raw.slice(5) };
  }
  throw new HttpError(400, "validation", "搜索范围无效");
}

function createFromBody(body: Record<string, unknown>, store: AppStoreLike): CreateMemoryRequest {
  const scope = parseScope(body["scope"]);
  const text = stringField(body, "text");
  if (text === undefined) {
    throw new HttpError(400, "validation", "请填写记忆内容", { text: "请填写记忆内容" });
  }
  if (text.trim() === "") {
    throw new HttpError(400, "validation", "记忆内容不能为空", { text: "记忆内容不能为空" });
  }
  // Same counting rule as the store: characters the owner sees, not UTF-16 units.
  if (memoryChars(text.trim()) > MEMORY_ENTRY_MAX_CHARS) {
    throw new HttpError(400, "validation", `单条记忆不能超过 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`, {
      text: `单条记忆不能超过 ${String(MEMORY_ENTRY_MAX_CHARS)} 字`,
    });
  }
  const request: CreateMemoryRequest = { scope, text };
  if (scope === "bot") request.botId = botIdOf(body, store);
  return request;
}

/** The bot a scope "bot" request is about; it must exist. */
function botIdOf(body: Record<string, unknown>, store: AppStoreLike): string {
  const botId = stringField(body, "botId");
  if (botId === undefined || botId === "") {
    throw new HttpError(400, "validation", "助手记忆需要 botId", { botId: "请选择机器人" });
  }
  if (store.bots.get(botId) === undefined) {
    throw new HttpError(404, "not_found", `未找到机器人：${botId}`);
  }
  return botId;
}

/** The note a body request is about: only a bot's own notes carry one. */
function botNoteOf(repo: MemoriesRepoLike, id: string): MemoryView & { botId: string } {
  const row = repo.get(id);
  if (row === undefined) {
    throw new HttpError(404, "not_found", "未找到这条记忆");
  }
  if (row.scope !== "bot" || row.kind !== "note" || row.botId === null) {
    throw new HttpError(400, "validation", "只有助手自己的笔记能带正文");
  }
  return { ...row, botId: row.botId };
}

function stringList(body: Record<string, unknown>, key: string): string[] {
  const value = body[key] ?? [];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    throw new HttpError(400, "validation", `${key} 必须是字符串数组`);
  }
  return value;
}

/**
 * GET/POST /memories, POST /memories/batch, PATCH/DELETE /memories/:id, GET/PUT /memories/:id/body,
 * GET /search.
 * Call from registerHttpRoutes inside the API_BASE plugin (no extra prefix).
 */
export function registerMemoryRoutes(
  api: FastifyInstance,
  deps: HttpDeps,
  requirePrincipal: RequirePrincipal,
): void {
  api.get("/memories", async (request) => {
    requirePrincipal(deps, request);
    const repo = memoriesOf(deps.store);
    const query = isRecord(request.query) ? request.query : {};
    const botId = stringField(query, "botId");
    const memories = botId === undefined ? repo.list() : repo.list(botId);
    const result: MemoryListResult = { memories: withNoteBodies(deps.dataDir, memories), usage: repo.usage() };
    return result;
  });

  api.post("/memories", async (request, reply) => {
    requirePrincipal(deps, request);
    const repo = memoriesOf(deps.store);
    const body = createFromBody(asBody(request.body), deps.store);
    const input: Parameters<MemoriesRepoLike["create"]>[0] = {
      scope: body.scope,
      text: body.text,
      createdAt: deps.now(),
    };
    if (body.botId !== undefined) input.botId = body.botId;
    let created: MemoryView;
    try {
      created = repo.create(input);
    } catch (error) {
      mapWriteError(error);
    }
    await refreshMemorySessions(deps, created.scope, created.botId);
    return reply.code(201).send(created);
  });

  api.patch("/memories/:id", async (request) => {
    requirePrincipal(deps, request);
    const repo = memoriesOf(deps.store);
    const id = (request.params as { id: string }).id;
    const body = asBody(request.body);
    const text = stringField(body, "text");
    if (text === undefined) {
      throw new HttpError(400, "validation", "请填写记忆内容", { text: "请填写记忆内容" });
    }
    let updated: MemoryView | undefined;
    try {
      updated = repo.update(id, text, deps.now());
    } catch (error) {
      mapWriteError(error);
    }
    if (updated === undefined) {
      throw new HttpError(404, "not_found", "未找到这条记忆");
    }
    await refreshMemorySessions(deps, updated.scope, updated.botId);
    return updated;
  });

  api.post("/memories/batch", async (request, reply) => {
    requirePrincipal(deps, request);
    const repo = memoriesOf(deps.store);
    const body = asBody(request.body);
    const scope = parseScope(body["scope"]);
    const botId = scope === "bot" ? botIdOf(body, deps.store) : null;
    const remove = stringList(body, "remove");
    const add = stringList(body, "add");
    if (remove.length === 0 && add.length === 0) return reply.code(204).send();
    try {
      repo.saveNotes(scope, botId, remove, add, deps.now());
    } catch (error) {
      mapWriteError(error);
    }
    if (botId !== null) for (const id of remove) deleteNoteBody(deps.dataDir, botId, id);
    await refreshMemorySessions(deps, scope, botId);
    return reply.code(204).send();
  });

  api.delete("/memories/:id", async (request, reply) => {
    requirePrincipal(deps, request);
    const repo = memoriesOf(deps.store);
    const id = (request.params as { id: string }).id;
    const existing = repo.get(id);
    if (existing === undefined) {
      throw new HttpError(404, "not_found", "未找到这条记忆");
    }
    if (!repo.delete(id)) {
      throw new HttpError(404, "not_found", "未找到这条记忆");
    }
    if (existing.botId !== null) deleteNoteBody(deps.dataDir, existing.botId, id);
    await refreshMemorySessions(deps, existing.scope, existing.botId);
    return reply.code(204).send();
  });

  api.get("/memories/:id/body", async (request) => {
    requirePrincipal(deps, request);
    const note = botNoteOf(memoriesOf(deps.store), (request.params as { id: string }).id);
    const result: NoteBody = { body: readNoteBody(deps.dataDir, note.botId, note.id) ?? "" };
    return result;
  });

  api.put("/memories/:id/body", async (request, reply) => {
    requirePrincipal(deps, request);
    const repo = memoriesOf(deps.store);
    const note = botNoteOf(repo, (request.params as { id: string }).id);
    const body = stringField(asBody(request.body), "body");
    if (body === undefined) {
      throw new HttpError(400, "validation", "请填写正文", { body: "请填写正文" });
    }
    writeNoteBody(deps.dataDir, note.botId, note.id, body);
    // Same text, new updated_at: the bot's memory revision moves, so its sessions hear of the change.
    repo.update(note.id, note.text, deps.now());
    await refreshMemorySessions(deps, "bot", note.botId);
    return reply.code(204).send();
  });

  api.get("/search", async (request) => {
    requirePrincipal(deps, request);
    const index = searchOf(deps.store);
    const query = isRecord(request.query) ? request.query : {};
    const q = stringField(query, "q") ?? "";
    const botId = stringField(query, "botId");
    const chat = parseChatScope(query["chat"]);
    const limit = parseLimit(query["limit"]);
    const options: { botId?: string; chat?: { botId: string } | { roomId: string }; limit?: number } = {};
    if (botId !== undefined) options.botId = botId;
    if (chat !== undefined) options.chat = chat;
    if (limit !== undefined) options.limit = limit;
    const result: SearchResult = { query: q, hits: index.search(q, options) };
    return result;
  });
}
