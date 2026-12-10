import type { FastifyInstance } from "fastify";
import { CSRF_HEADER, DEFAULT_BRAND_NAME, DEFAULT_PREFERENCES, type Preferences, type TotpEnrollment, type TotpStatus } from "@pibot/protocol";
import { randomUUID } from "node:crypto";
import { hashPassword, isLoopbackAddress, LoginRateLimiter, newApiToken, sha256Hex, SESSION_TTL_MS, sessionCookieHeader, clearSessionCookieHeader, requireCsrfHeader, setupAllowedHere, validatePassword, verifyPassword } from "./auth.js";
import { HttpError, isRecord, stringField } from "./errors.js";
import type { HttpDeps } from "./http-deps.js";
import { asRecord, clientIp, headerMap, isSecure, remoteAddressOf, toProfile, parseMutedBots, parsePreferences, parseTheme, daysAgoDate, toSessionView } from "./http-parse.js";
import { issueSession, lookupPrincipal, requirePrincipal } from "./auth-http.js";
import { transcribeAvailable } from "./routes-transcribe.js";
import { checkTotp, newTotpSecret, totpUri } from "./totp.js";
import { renderSVG } from "uqr";

const TOTP_PENDING_TTL_MS = 10 * 60 * 1000;

export function registerAuthRoutes(api: FastifyInstance, deps: HttpDeps): void {
  const limiter = new LoginRateLimiter();
  // scrypt shares libuv's four threads with DNS and file I/O: unauthenticated guesses must not take them all.
  const MAX_PASSWORD_CHECKS = 2;
  let checking = 0;
  const pendingTotp = new Map<string, { secret: string; expiresAt: number }>();

  /** Counts the attempt before the slow hash, so parallel requests cannot all slip past the limit. */
  async function checkPassword(
    ip: string,
    now: number,
    password: string,
    hash: string,
    clearFailuresOnSuccess = true,
  ): Promise<boolean> {
    if (limiter.isBlocked(ip, now) || checking >= MAX_PASSWORD_CHECKS) {
      throw new HttpError(429, "rate_limited", "尝试过于频繁，请稍后再试");
    }
    limiter.fail(ip, now);
    checking += 1;
    try {
      if (!(await verifyPassword(password, hash))) return false;
    } finally {
      checking -= 1;
    }
    if (clearFailuresOnSuccess) limiter.succeed(ip);
    return true;
  }

  api.get("/local-login", async (request, reply) => {
    const query = isRecord(request.query) ? request.query : {};
    const remote = request.socket.remoteAddress ?? request.ip;
    if (deps.localLogin === undefined || !isLoopbackAddress(remote) || !deps.localLogin.consume(stringField(query, "token"), deps.now())) {
      const brandName = deps.branding?.info().name ?? DEFAULT_BRAND_NAME;
      return reply.code(410).type("text/plain; charset=utf-8").send(`登录链接已失效，请重新启动 ${brandName}。`);
    }
    let owner = deps.store.owner.get();
    if (owner === undefined) {
      owner = deps.store.owner.create({
        passwordHash: "",
        displayName: "主人",
        preferencesJson: JSON.stringify(DEFAULT_PREFERENCES),
        createdAt: deps.now(),
      });
      deps.store.bots.seedDefault?.(deps.now());
    }
    issueSession(deps, request, reply, owner);
    return reply.redirect("/");
  });
api.get("/auth/state", async (request) => {
  const owner = deps.store.owner.get();
  const remote = remoteAddressOf(request);
  const allowed = setupAllowedHere({
    ip: request.ip,
    headers: headerMap(request),
    ...(remote !== undefined ? { remoteAddress: remote } : {}),
  });
  const principal = lookupPrincipal(deps, request);
  const signedIn = principal !== undefined && owner !== undefined;
  return {
    setupRequired: owner === undefined,
    setupAllowedHere: allowed,
    ...(owner?.passwordHash === "" ? { passwordless: true as const } : {}),
    signedIn,
    dictation: transcribeAvailable(deps),
    ...(signedIn && principal.kind === "session"
      ? { csrfToken: principal.csrfToken, profile: toProfile(owner) }
      : signedIn
        ? { profile: toProfile(owner) }
        : {}),
  };
});

api.post("/auth/setup", async (request, reply) => {
  if (deps.store.owner.get() !== undefined) {
    throw new HttpError(409, "conflict", "已经完成初始设置");
  }
  const remote = remoteAddressOf(request);
  const allowed = setupAllowedHere({
    ip: request.ip,
    headers: headerMap(request),
    ...(remote !== undefined ? { remoteAddress: remote } : {}),
  });
  if (!allowed) {
    throw new HttpError(403, "setup_forbidden", "请在服务器本机打开此页面完成设置");
  }
  const body = asRecord(request.body);
  const password = stringField(body, "password");
  if (password === undefined) {
    throw new HttpError(400, "validation", "请输入密码", { password: "请输入密码" });
  }
  validatePassword(password, deps.minPasswordLength);
  const displayName = stringField(body, "displayName")?.trim() || "主人";
  const passwordHash = await hashPassword(password);
  // Another setup (or local login) may have created the owner while scrypt was running.
  if (deps.store.owner.get() !== undefined) {
    throw new HttpError(409, "conflict", "已经完成初始设置");
  }
  const owner = deps.store.owner.create({
    passwordHash,
    displayName,
    preferencesJson: JSON.stringify(DEFAULT_PREFERENCES),
    createdAt: deps.now(),
  });
  deps.store.bots.seedDefault?.(deps.now());
  const result = issueSession(deps, request, reply, owner);
  return reply.code(200).send(result);
});

api.post("/auth/login", async (request, reply) => {
  const owner = deps.store.owner.get();
  if (owner === undefined) {
    throw new HttpError(409, "setup_required", "请先完成初始设置");
  }
  const body = asRecord(request.body);
  const password = stringField(body, "password");
  if (password === undefined) {
    throw new HttpError(400, "validation", "请输入密码", { password: "请输入密码" });
  }
  const ip = clientIp(request, deps.trustProxy);
  const now = deps.now();
  const totpSecret = owner.totpSecret;
  if (!(await checkPassword(ip, now, password, owner.passwordHash, totpSecret === null))) {
    throw new HttpError(401, "bad_password", "密码不正确");
  }
  if (totpSecret !== null) {
    const code = stringField(body, "code");
    if (code === undefined) {
      throw new HttpError(401, "totp_required", "请输入身份验证器中的 6 位代码");
    }
    const result = checkTotp(totpSecret, code, now, owner.totpLastUsedStep);
    if (!result.ok) {
      throw new HttpError(401, "bad_totp", "验证码不正确或已使用");
    }
    const consumed = deps.store.owner.setTotpLastUsedStep(result.step);
    if (consumed === false) {
      throw new HttpError(401, "bad_totp", "验证码不正确或已使用");
    }
    limiter.succeed(ip);
  }
  return reply.code(200).send(issueSession(deps, request, reply, owner));
});

api.get("/auth/totp", async (request): Promise<TotpStatus> => {
    requirePrincipal(deps, request);
    const owner = deps.store.owner.get();
    if (owner === undefined) throw new HttpError(401, "unauthorized", "请先登录");
    return { enabled: owner.totpSecret !== null };
  });

api.post("/auth/totp/enroll", async (request, reply): Promise<TotpEnrollment> => {
    const principal = requirePrincipal(deps, request);
    if (principal.kind !== "session") throw new HttpError(403, "forbidden", "请使用浏览器会话设置两步验证");
    const owner = deps.store.owner.get();
    if (owner === undefined) throw new HttpError(401, "unauthorized", "请先登录");
    if (owner.totpSecret !== null) {
      throw new HttpError(409, "conflict", "两步验证已经开启");
    }
    const currentPassword = stringField(asRecord(request.body), "currentPassword");
    if (currentPassword === undefined) throw new HttpError(400, "validation", "请输入当前密码");
    const ip = clientIp(request, deps.trustProxy);
    if (!(await checkPassword(ip, deps.now(), currentPassword, owner.passwordHash))) {
      throw new HttpError(401, "bad_password", "当前密码不正确");
    }
    const secret = newTotpSecret();
    pendingTotp.set(owner.userId, { secret, expiresAt: deps.now() + TOTP_PENDING_TTL_MS });
    const brandName = deps.branding?.info().name ?? DEFAULT_BRAND_NAME;
    const uri = totpUri(secret, brandName, owner.displayName);
    return reply.code(200).send({ uri, secret, qrSvg: renderSVG(uri, { border: 4, pixelSize: 4 }) });
  });

api.post("/auth/totp/enable", async (request, reply) => {
    const principal = requirePrincipal(deps, request);
    if (principal.kind !== "session") throw new HttpError(403, "forbidden", "请使用浏览器会话设置两步验证");
    const owner = deps.store.owner.get();
    if (owner === undefined) throw new HttpError(401, "unauthorized", "请先登录");
    const body = asRecord(request.body);
    const currentPassword = stringField(body, "currentPassword");
    const code = stringField(body, "code");
    if (currentPassword === undefined || code === undefined) throw new HttpError(400, "validation", "请填写当前密码和验证码");
    const ip = clientIp(request, deps.trustProxy);
    if (!(await checkPassword(ip, deps.now(), currentPassword, owner.passwordHash))) {
      throw new HttpError(401, "bad_password", "当前密码不正确");
    }
    const pending = pendingTotp.get(owner.userId);
    if (pending === undefined || pending.expiresAt <= deps.now()) {
      pendingTotp.delete(owner.userId);
      throw new HttpError(409, "conflict", "两步验证设置已过期，请重新开始");
    }
    const result = checkTotp(pending.secret, code, deps.now());
    if (!result.ok) throw new HttpError(401, "bad_totp", "验证码不正确");
    deps.store.owner.setTotp(pending.secret, result.step);
    pendingTotp.delete(owner.userId);
    deps.store.sessions.deleteOthers(principal.session.id);
    deps.onAuthRevoked?.();
    return reply.code(204).send();
  });

api.post("/auth/totp/disable", async (request, reply) => {
    const principal = requirePrincipal(deps, request);
    if (principal.kind !== "session") throw new HttpError(403, "forbidden", "请使用浏览器会话关闭两步验证");
    const owner = deps.store.owner.get();
    if (owner === undefined) throw new HttpError(401, "unauthorized", "请先登录");
    const body = asRecord(request.body);
    const currentPassword = stringField(body, "currentPassword");
    const code = stringField(body, "code");
    if (currentPassword === undefined || code === undefined) throw new HttpError(400, "validation", "请填写当前密码和验证码");
    const ip = clientIp(request, deps.trustProxy);
    if (!(await checkPassword(ip, deps.now(), currentPassword, owner.passwordHash, false))) {
      throw new HttpError(401, "bad_password", "当前密码不正确");
    }
    if (owner.totpSecret === null) {
      throw new HttpError(409, "conflict", "两步验证尚未开启");
    }
    const result = checkTotp(owner.totpSecret, code, deps.now(), owner.totpLastUsedStep);
    if (!result.ok) throw new HttpError(401, "bad_totp", "验证码不正确或已使用");
    deps.store.owner.setTotp(null, null);
    limiter.succeed(ip);
    pendingTotp.delete(owner.userId);
    return reply.code(204).send();
  });

api.post("/auth/logout", async (request, reply) => {
  const principal = lookupPrincipal(deps, request);
  if (principal?.kind === "session") {
    requireCsrfHeader(request.headers[CSRF_HEADER], principal.csrfToken);
    deps.store.sessions.delete(principal.session.id);
    deps.onAuthRevoked?.();
  }
  reply.header("set-cookie", clearSessionCookieHeader(isSecure(request)));
  return reply.code(204).send();
});

api.post("/auth/password", async (request, reply) => {
  const principal = requirePrincipal(deps, request);
  if (principal.kind !== "session") {
    throw new HttpError(403, "forbidden", "请使用浏览器会话修改密码");
  }
  const owner = deps.store.owner.get();
  if (owner === undefined) {
    throw new HttpError(401, "unauthorized", "请先登录");
  }
  const body = asRecord(request.body);
  const currentPassword = stringField(body, "currentPassword");
  const newPassword = stringField(body, "newPassword");
  if (currentPassword === undefined || newPassword === undefined) {
    throw new HttpError(400, "validation", "请填写当前密码和新密码");
  }
  // The same limiter the login form uses: a signed-in browser must not become a free
  // oracle for guessing the current password.
  const ip = clientIp(request, deps.trustProxy);
  const now = deps.now();
  if (owner.passwordHash !== "") {
    if (!(await checkPassword(ip, now, currentPassword, owner.passwordHash))) {
      throw new HttpError(401, "bad_password", "当前密码不正确", {
        currentPassword: "当前密码不正确",
      });
    }
  }
  validatePassword(newPassword, deps.minPasswordLength);
  deps.store.owner.setPasswordHash(await hashPassword(newPassword));
  deps.store.sessions.deleteOthers(principal.session.id);
  deps.onAuthRevoked?.();
  return reply.code(204).send();
});

api.get("/me", async (request) => {
  requirePrincipal(deps, request);
  const owner = deps.store.owner.get();
  if (owner === undefined) throw new HttpError(401, "unauthorized", "请先登录");
  return toProfile(owner);
});

api.patch("/me", async (request) => {
  requirePrincipal(deps, request);
  const owner = deps.store.owner.get();
  if (owner === undefined) throw new HttpError(401, "unauthorized", "请先登录");
  const body = asRecord(request.body);
  const patch: {
    displayName?: string;
    avatar?: string | null;
    preferencesJson?: string;
  } = {};
  if (body["displayName"] !== undefined) {
    const displayName = stringField(body, "displayName")?.trim();
    if (displayName === undefined || displayName === "") {
      throw new HttpError(400, "validation", "昵称不能为空", { displayName: "昵称不能为空" });
    }
    patch.displayName = displayName;
  }
  if (body["avatar"] !== undefined) {
    const avatar = body["avatar"];
    if (avatar !== null && typeof avatar !== "string") {
      throw new HttpError(400, "validation", "头像无效", { avatar: "头像无效" });
    }
    patch.avatar = avatar;
  }
  if (body["preferences"] !== undefined) {
    if (!isRecord(body["preferences"])) {
      throw new HttpError(400, "validation", "偏好设置无效");
    }
    const current = parsePreferences(owner.preferencesJson);
    const pref = body["preferences"];
    const theme = parseTheme(pref["theme"]);
    const merged: Preferences = {
      theme: theme ?? current.theme,
      enterToSend:
        typeof pref["enterToSend"] === "boolean" ? pref["enterToSend"] : current.enterToSend,
      notifyOnProactive:
        typeof pref["notifyOnProactive"] === "boolean"
          ? pref["notifyOnProactive"]
          : current.notifyOnProactive,
      showSilentTurns:
        typeof pref["showSilentTurns"] === "boolean"
          ? pref["showSilentTurns"]
          : current.showSilentTurns,
      mutedBots: parseMutedBots(pref["mutedBots"]) ?? current.mutedBots,
    };
    patch.preferencesJson = JSON.stringify(merged);
  }
  const updated = deps.store.owner.updateProfile(patch) ?? owner;
  return toProfile(updated);
});

api.get("/me/sessions", async (request) => {
  const principal = requirePrincipal(deps, request);
  const currentId = principal.kind === "session" ? principal.session.id : undefined;
  return {
    sessions: deps.store.sessions.listLive(deps.now()).map((row) => toSessionView(row, currentId)),
  };
});

api.delete("/me/sessions/:id", async (request, reply) => {
  const principal = requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  if (!deps.store.sessions.delete(id)) {
    throw new HttpError(404, "not_found", "未找到该登录设备");
  }
  deps.onAuthRevoked?.();
  if (principal.kind === "session" && principal.session.id === id) {
    reply.header("set-cookie", clearSessionCookieHeader(isSecure(request)));
  }
  return reply.code(204).send();
});

api.get("/me/tokens", async (request) => {
  requirePrincipal(deps, request);
  return {
    tokens: deps.store.tokens.list().map((row) => ({
      id: row.id,
      label: row.label,
      prefix: row.prefix,
      createdAt: row.createdAt,
      ...(row.lastUsedAt !== null ? { lastUsedAt: row.lastUsedAt } : {}),
    })),
  };
});

api.post("/me/tokens", async (request, reply) => {
  requirePrincipal(deps, request);
  const label = stringField(asRecord(request.body), "label")?.trim();
  if (label === undefined || label === "") {
    throw new HttpError(400, "validation", "请填写令牌名称", { label: "请填写令牌名称" });
  }
  const { token, prefix } = newApiToken();
  const view = deps.store.tokens.create({
    id: randomUUID(),
    tokenHash: sha256Hex(token),
    label,
    prefix,
    createdAt: deps.now(),
  });
  return reply.code(200).send({
    token,
    view: {
      id: view.id,
      label: view.label,
      prefix: view.prefix,
      createdAt: view.createdAt,
    },
  });
});

api.delete("/me/tokens/:id", async (request, reply) => {
  requirePrincipal(deps, request);
  const id = (request.params as { id: string }).id;
  if (!deps.store.tokens.delete(id)) {
    throw new HttpError(404, "not_found", "未找到该令牌");
  }
  deps.onAuthRevoked?.();
  return reply.code(204).send();
});

api.get("/me/usage", async (request) => {
  requirePrincipal(deps, request);
  const query = isRecord(request.query) ? request.query : {};
  const rawDays = query["days"];
  // Number("1.5") stays 1.5 so the integer check below rejects it; parseInt would
  // silently turn "1.5" and "10abc" into a different window than the client asked for.
  const parsed = rawDays === undefined ? 30 : typeof rawDays === "string" ? Number(rawDays) : rawDays;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
    throw new HttpError(400, "validation", "天数需在 1 到 365 之间");
  }
  const from = daysAgoDate(parsed, deps.now());
  return { days: parsed, rows: deps.store.usage.listSince(from) };
});

}
