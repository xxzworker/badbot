import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CSRF_HEADER, SESSION_COOKIE } from "@pibot/protocol";
import type { AuthSessionView, Profile, ProviderId, ProviderModelInfo, ProviderTestResult, SearchEngine } from "@pibot/protocol";
import type { HttpDeps } from "./routes.js";
import type { Principal } from "./http-parse.js";
import type { OwnerRecord } from "./contracts.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import {
  csrfTokenFromSession,
  newSessionToken,
  originAllowed,
  readBearer,
  readCookie,
  requireCsrfHeader,
  SESSION_MAX_LIFE_MS,
  SESSION_RENEW_REMAINING_MS,
  SESSION_TTL_MS,
  SESSION_TOUCH_INTERVAL_MS,
  sessionCookieHeader,
  sessionLabel,
  safeEqual,
  sha256Hex,
} from "./auth.js";
import { BAILIAN_PROVIDER_ID, buildProviderTestRequest, isBailianServiceUrl, isProviderId } from "./providers.js";
import { clientIp, cookieHeader, hostOf, isSecure, originOf, toProfile } from "./http-parse.js";

const renewedSessions = new WeakMap<FastifyRequest, { token: string; expiresAt: number }>();

/** Keep the browser's expiry in sync with the sliding database expiry. */
export function refreshSessionCookie(request: FastifyRequest, reply: FastifyReply, now: number): void {
  const renewal = renewedSessions.get(request);
  renewedSessions.delete(request);
  if (renewal === undefined || reply.hasHeader("set-cookie")) return;
  reply.header("set-cookie", sessionCookieHeader(renewal.token, Math.max(0, Math.floor((renewal.expiresAt - now) / 1000)), isSecure(request)));
}

function httpFailureMessage(status: number): string {
  if (status === 401 || status === 403) return `密钥无效或没有权限（HTTP ${status}）`;
  if (status === 404) return "接口地址不对（HTTP 404），OpenAI 兼容地址一般以 /v1 结尾";
  if (status === 429) return "请求太频繁或额度用完（HTTP 429）";
  return `连接失败（HTTP ${status}）`;
}

/** OpenAI `{ data: [{ id }] }` and Bailian `{ output: { models: [{ model }] } }` catalogue shapes. */
function modelDetailsOf(body: unknown): ProviderModelInfo[] {
  if (!isRecord(body)) return [];
  const raw: unknown[] = Array.isArray(body["data"])
    ? body["data"]
    : isRecord(body["output"]) && Array.isArray(body["output"]["models"])
      ? body["output"]["models"]
      : [];
  const numberField = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  const details = new Map<string, ProviderModelInfo>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry["id"] === "string" ? entry["id"] : typeof entry["model"] === "string" ? entry["model"] : undefined;
    if (id === undefined || id.trim() === "") continue;
    const capabilities = Array.isArray(entry["capabilities"])
      ? entry["capabilities"].filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase())
      : [];
    const info = isRecord(entry["model_info"]) ? entry["model_info"] : undefined;
    const name = typeof entry["name"] === "string" && entry["name"].trim() !== "" ? entry["name"] : id;
    const contextWindow = numberField(info?.["context_window"]);
    const maxTokens = numberField(info?.["max_output_tokens"]);
    const maxReasoningTokens = numberField(info?.["max_reasoning_tokens"]);
    details.set(id, {
      id,
      name,
      reasoning: entry["reasoning"] === true || capabilities.includes("reasoning"),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(maxReasoningTokens === undefined ? {} : { maxReasoningTokens }),
    });
    if (details.size >= 500) break;
  }
  return [...details.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function bailianPageOf(body: unknown): { total: number; pageNo: number; pageSize: number } | undefined {
  if (!isRecord(body) || !isRecord(body["output"])) return undefined;
  const output = body["output"];
  const total = output["total"];
  const pageNo = output["page_no"];
  const pageSize = output["page_size"];
  if (
    typeof total !== "number" || !Number.isFinite(total) || total <= 0 ||
    typeof pageNo !== "number" || !Number.isFinite(pageNo) || pageNo < 1 ||
    typeof pageSize !== "number" || !Number.isFinite(pageSize) || pageSize < 1
  ) return undefined;
  return { total: Math.trunc(total), pageNo: Math.trunc(pageNo), pageSize: Math.trunc(pageSize) };
}

/**
 * Check an endpoint slot's key or address with one tiny request. Chat providers are checked
 * through pi instead (core's probeChatProvider), because pi already knows how each of them
 * authenticates and speaks; the optional Bailian override and pibot-owned slots use URLs here.
 */
export async function testProvider(
  id: ProviderId,
  input: { apiKey?: string; baseUrl?: string; engine?: SearchEngine },
  fetchFn: typeof fetch,
): Promise<ProviderTestResult> {
  const built = buildProviderTestRequest(id, input);
  if (!built.ok) return { ok: false, message: built.message };
  const started = Date.now();
  try {
    const response = await fetchFn(built.request.url, {
      method: built.request.method,
      headers: built.request.headers,
      ...(built.request.body !== undefined ? { body: built.request.body } : {}),
    });
    const latencyMs = Date.now() - started;
    if (!response.ok) return { ok: false, message: httpFailureMessage(response.status), latencyMs };
    const firstBody: unknown = id === "custom" || id === BAILIAN_PROVIDER_ID ? await response.json().catch(() => undefined) : undefined;
    let modelDetails = id === "custom" || id === BAILIAN_PROVIDER_ID ? modelDetailsOf(firstBody) : [];
    const page = isBailianServiceUrl(input.baseUrl ?? "") ? bailianPageOf(firstBody) : undefined;
    if (page !== undefined && page.pageNo * page.pageSize < page.total) {
      const pageUrl = new URL(built.request.url);
      for (let pageNo = page.pageNo + 1; pageNo <= Math.ceil(page.total / page.pageSize) && pageNo <= 20; pageNo += 1) {
        pageUrl.searchParams.set("page_no", String(pageNo));
        const next = await fetchFn(pageUrl.toString(), { method: "GET", headers: built.request.headers });
        if (!next.ok) break;
        const nextBody: unknown = await next.json().catch(() => undefined);
        modelDetails = [...new Map([...modelDetails, ...modelDetailsOf(nextBody)].map((model) => [model.id, model])).values()]
          .sort((left, right) => left.id.localeCompare(right.id));
      }
    }
    const models = modelDetails.map((model) => model.id);
    return {
      ok: true,
      message: "连接成功",
      latencyMs,
      ...(models.length > 0 ? { models } : {}),
      ...(modelDetails.length > 0 ? { modelDetails } : {}),
    };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `连接失败：${message}`, latencyMs };
  }
}

export function issueSession(
  deps: HttpDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  owner: OwnerRecord,
): { csrfToken: string; profile: Profile } {
  const now = deps.now();
  const token = newSessionToken();
  const id = randomUUID();
  const ua = request.headers["user-agent"];
  deps.store.sessions.create({
    id,
    tokenHash: sha256Hex(token),
    label: sessionLabel(typeof ua === "string" ? ua : undefined),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + SESSION_TTL_MS,
    ip: clientIp(request, deps.trustProxy),
  });
  reply.header("set-cookie", sessionCookieHeader(token, Math.floor(SESSION_TTL_MS / 1000), isSecure(request)));
  return { csrfToken: csrfTokenFromSession(token), profile: toProfile(owner) };
}

export function lookupPrincipal(
  deps: HttpDeps,
  request: FastifyRequest,
  allowQueryToken = false,
): Principal | undefined {
  const now = deps.now();
  const bearer = readBearer(request.headers.authorization);
  const query = isRecord(request.query) ? request.query : {};
  const queryToken = allowQueryToken ? stringField(query, "token") : undefined;
  const presented = bearer ?? queryToken;
  if (presented !== undefined) {
    if (deps.envToken !== undefined && safeEqual(presented, deps.envToken)) {
      return { kind: "token" };
    }
    const row = deps.store.tokens.getByTokenHash(sha256Hex(presented));
    if (row === undefined) return undefined;
    if (row.lastUsedAt === null || now - row.lastUsedAt >= SESSION_TOUCH_INTERVAL_MS) {
      deps.store.tokens.touchLastUsed(row.id, now);
    }
    return { kind: "token", tokenId: row.id };
  }
  const cookie = readCookie(cookieHeader(request), SESSION_COOKIE);
  if (cookie === undefined) return undefined;
  const session = deps.store.sessions.getByTokenHash(sha256Hex(cookie));
  if (session === undefined || session.expiresAt <= now) return undefined;
  if (now - session.lastSeenAt >= SESSION_TOUCH_INTERVAL_MS) {
    let expiresAt = session.expiresAt;
    if (expiresAt - now < SESSION_RENEW_REMAINING_MS) {
      expiresAt = Math.min(now + SESSION_TTL_MS, session.createdAt + SESSION_MAX_LIFE_MS);
    }
    deps.store.sessions.touch(session.id, now, expiresAt, clientIp(request, deps.trustProxy));
    if (expiresAt > session.expiresAt) renewedSessions.set(request, { token: cookie, expiresAt });
  }
  return {
    kind: "session",
    session,
    token: cookie,
    csrfToken: csrfTokenFromSession(cookie),
  };
}

export function requirePrincipal(deps: HttpDeps, request: FastifyRequest): Principal {
  const principal = lookupPrincipal(deps, request);
  if (principal === undefined) {
    throw new HttpError(401, "unauthorized", "请先登录");
  }
  const method = request.method.toUpperCase();
  if (principal.kind === "session" && method !== "GET" && method !== "HEAD") {
    requireCsrfHeader(request.headers[CSRF_HEADER], principal.csrfToken);
  }
  return principal;
}

/** Re-check an open WebSocket's upgrade request against the current sessions and tokens. */
export function stillAuthorized(deps: HttpDeps, request: FastifyRequest): boolean {
  return lookupPrincipal(deps, request, true) !== undefined;
}

export function wsAuthorized(deps: HttpDeps, request: FastifyRequest): boolean {
  if (!originAllowed(originOf(request), hostOf(request))) return false;
  return lookupPrincipal(deps, request, true) !== undefined;
}
