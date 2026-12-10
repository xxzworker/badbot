import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { HostInput, HostTestRequest, HostView } from "@pibot/protocol";
import { HttpError, isRecord, numberField, stringField } from "./errors.js";
import type { AppStoreLike } from "./contracts.js";

interface HostRecordLike extends HostView {}

interface SshLike {
  publicKey(): Promise<string>;
  storePrivateKey(hostId: string, value: string): Promise<void>;
  installKey(host: { name: string; host: string; port: number; user: string; via?: string }, password: string): Promise<void>;
  test(id: string, resetHostKey?: boolean): Promise<{ ok: boolean; message: string; host: HostRecordLike }>;
}

export interface HostRouteDeps {
  store: AppStoreLike;
  ssh: SshLike;
  now: () => number;
  onHostChanged?: (hostId: string) => Promise<void>;
}

type Principal = (request: FastifyRequest) => unknown;

const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function validateHostInput(body: unknown, existing?: HostView): HostInput {
  if (!isRecord(body)) throw new HttpError(400, "validation", "请求体必须是 JSON 对象");
  const id = existing?.id ?? stringField(body, "id");
  const name = stringField(body, "name")?.trim() ?? existing?.name;
  const host = stringField(body, "host")?.trim() ?? existing?.host;
  const user = stringField(body, "user")?.trim() ?? existing?.user;
  const port = body["port"] === undefined ? (existing?.port ?? 22) : numberField(body, "port");
  const dir = body["dir"] === undefined ? (existing?.dir ?? "~") : stringField(body, "dir")?.trim();
  if (id === undefined || !HOST_ID_RE.test(id)) throw new HttpError(400, "validation", "机器 id 需为 1–32 位小写字母、数字或短横线");
  if (name === undefined || name === "") throw new HttpError(400, "validation", "请填写机器名称");
  if (host === undefined || host === "" || /[\s/\\]/.test(host)) throw new HttpError(400, "validation", "主机地址无效");
  if (user === undefined || user === "" || /[\s/@]/.test(user)) throw new HttpError(400, "validation", "登录用户无效");
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "validation", "端口需在 1 到 65535 之间");
  if (dir === undefined || dir === "") throw new HttpError(400, "validation", "工作目录不能为空");
  const result: HostInput = { id, name, host, port, user, dir };
  if (body["privateKey"] !== undefined) {
    const privateKey = body["privateKey"];
    if (typeof privateKey !== "string") throw new HttpError(400, "validation", "私钥无效");
    result.privateKey = privateKey;
  }
  if (body["password"] !== undefined) {
    const password = body["password"];
    if (typeof password !== "string") throw new HttpError(400, "validation", "密码无效");
    if (password !== "") result.password = password;
  }
  const via = body["via"] === undefined ? existing?.via : body["via"];
  if (via !== undefined && via !== null && via !== "") {
    if (typeof via !== "string" || !HOST_ID_RE.test(via)) throw new HttpError(400, "validation", "经由的电脑无效");
    result.via = via;
  } else if (via !== undefined) result.via = null;
  return result;
}

/** One hop: the machine gone through connects directly, and is not itself gone through to reach this one. */
function checkVia(hosts: NonNullable<AppStoreLike["hosts"]>, id: string, via: string | null | undefined): void {
  if (via === undefined || via === null) return;
  if (via === id) throw new HttpError(400, "validation", "不能经由自己");
  const jump = hosts.get(via);
  if (jump === undefined) throw new HttpError(400, "validation", `没有这台电脑：${via}`);
  if (jump.via !== undefined) throw new HttpError(400, "validation", `${jump.name} 自己也要经由别的电脑，只支持经由一台`);
  if (hosts.list().some((host) => host.via === id)) {
    throw new HttpError(400, "validation", "别的电脑经由这台，这台只能直连");
  }
}

/** Adds pibot's key with the one-time password; the password goes no further than this call. */
async function installKeyWithPassword(ssh: SshLike, input: HostInput): Promise<void> {
  if (input.password === undefined) return;
  try {
    await ssh.installKey({
      name: input.name, host: input.host, port: input.port ?? 22, user: input.user,
      ...(typeof input.via === "string" ? { via: input.via } : {}),
    }, input.password);
  } catch (error) {
    throw new HttpError(400, "validation", error instanceof Error ? error.message : "密码登录失败", {
      password: error instanceof Error ? error.message : "密码登录失败",
    });
  }
}

export function hostView(host: HostRecordLike): HostView {
  return {
    id: host.id,
    name: host.name,
    host: host.host,
    port: host.port,
    user: host.user,
    dir: host.dir,
    hasOwnKey: host.hasOwnKey,
    status: host.status,
    ...(host.error === undefined ? {} : { error: host.error }),
    ...(host.fingerprint === undefined ? {} : { fingerprint: host.fingerprint }),
    ...(host.lastCheckedAt === undefined ? {} : { lastCheckedAt: host.lastCheckedAt }),
    ...(host.via === undefined ? {} : { via: host.via }),
    ...(host.profile === undefined ? {} : { profile: host.profile }),
  };
}

const publicKeyErrors = new Set<string>();

function logPublicKeyFailure(error: unknown): void {
  const rawReason = error instanceof Error ? error.message : String(error);
  const reason = rawReason.split(/\r?\n/, 1)[0]?.replace(/(?:^|\s)(?:\/|[A-Za-z]:[\\/])[^\s]*/g, " <path>") ?? "unknown error";
  if (publicKeyErrors.has(reason)) return;
  publicKeyErrors.add(reason);
  console.error(`无法生成 SSH 公钥：${reason}`);
}

export async function registerHostRoutes(
  api: FastifyInstance,
  deps: HostRouteDeps,
  requirePrincipal: Principal,
): Promise<void> {
  api.get("/hosts", async (request) => {
    requirePrincipal(request);
    let publicKey = "";
    try { publicKey = await deps.ssh.publicKey(); }
    catch (error) { logPublicKeyFailure(error); }
    return { hosts: deps.store.hosts?.list().map(hostView) ?? [], publicKey };
  });

  api.post("/hosts", async (request, reply) => {
    requirePrincipal(request);
    if (deps.store.hosts === undefined) throw new HttpError(404, "not_found", "远程机器功能不可用");
    const input = validateHostInput(request.body);
    if (deps.store.hosts.get(input.id) !== undefined) throw new HttpError(409, "conflict", `机器 ${input.id} 已存在`);
    checkVia(deps.store.hosts, input.id, input.via);
    await installKeyWithPassword(deps.ssh, input);
    let hasOwnKey = false;
    if (input.password === undefined && input.privateKey !== undefined && input.privateKey !== "") {
      try { await deps.ssh.storePrivateKey(input.id, input.privateKey); hasOwnKey = true; }
      catch { throw new HttpError(400, "validation", "私钥无效"); }
    }
    const { password: _password, via, ...record } = input;
    const created = deps.store.hosts.create({ ...record, hasOwnKey, ...(typeof via === "string" ? { via } : {}) });
    return reply.code(201).send(hostView(created));
  });

  api.put("/hosts/:id", async (request) => {
    requirePrincipal(request);
    if (deps.store.hosts === undefined) throw new HttpError(404, "not_found", "远程机器功能不可用");
    const id = (request.params as { id: string }).id;
    const existing = deps.store.hosts.get(id);
    if (existing === undefined) throw new HttpError(404, "not_found", `未找到机器：${id}`);
    const input = validateHostInput(request.body, existing);
    const body = isRecord(request.body) ? request.body : {};
    checkVia(deps.store.hosts, id, input.via);
    await installKeyWithPassword(deps.ssh, input);
    let hasOwnKey = existing.hasOwnKey;
    if (input.password !== undefined) hasOwnKey = false;
    else if (body["privateKey"] !== undefined) {
      const privateKey = input.privateKey ?? "";
      if (privateKey === "") hasOwnKey = false;
      else {
        try { await deps.ssh.storePrivateKey(id, privateKey); hasOwnKey = true; }
        catch { throw new HttpError(400, "validation", "私钥无效"); }
      }
    }
    // Another address can be another machine: what it has is looked at again on its next test or use.
    const moved = existing.host !== input.host || existing.port !== (input.port ?? 22) || existing.user !== input.user;
    const updated = deps.store.hosts.update(id, {
      ...(moved ? { profile: null, loginPath: null } : {}),
      via: input.via ?? null,
      name: input.name,
      host: input.host,
      port: input.port ?? 22,
      user: input.user,
      dir: input.dir ?? "~",
      hasOwnKey,
      status: "unknown",
      error: null,
      fingerprint: null,
      lastCheckedAt: null,
    });
    if (updated === undefined) throw new HttpError(404, "not_found", `未找到机器：${id}`);
    if (
      existing.name !== updated.name || existing.host !== updated.host || existing.port !== updated.port ||
      existing.user !== updated.user || existing.dir !== updated.dir || existing.hasOwnKey !== updated.hasOwnKey ||
      existing.via !== updated.via
    ) await deps.onHostChanged?.(id);
    return hostView(updated);
  });

  api.delete("/hosts/:id", async (request, reply) => {
    requirePrincipal(request);
    if (deps.store.hosts === undefined) throw new HttpError(404, "not_found", "远程机器功能不可用");
    const id = (request.params as { id: string }).id;
    const host = deps.store.hosts.get(id);
    if (host === undefined) throw new HttpError(404, "not_found", `未找到机器：${id}`);
    if (deps.store.bots.list().some((bot) => bot.machine === id)) throw new HttpError(409, "conflict", "这台机器仍被机器人使用");
    const through = deps.store.hosts.list().find((item) => item.via === id);
    if (through !== undefined) throw new HttpError(409, "conflict", `${through.name} 经由这台电脑连接，先改掉它`);
    if (!deps.store.hosts.delete(id)) throw new HttpError(404, "not_found", `未找到机器：${id}`);
    return reply.code(204).send();
  });

  api.post("/hosts/:id/test", async (request) => {
    requirePrincipal(request);
    if (deps.store.hosts === undefined) throw new HttpError(404, "not_found", "远程机器功能不可用");
    const id = (request.params as { id: string }).id;
    if (deps.store.hosts.get(id) === undefined) throw new HttpError(404, "not_found", `未找到机器：${id}`);
    const body = isRecord(request.body) ? request.body : {};
    if (body["resetHostKey"] !== undefined && typeof body["resetHostKey"] !== "boolean") throw new HttpError(400, "validation", "重新信任参数无效");
    const previous = deps.store.hosts.get(id);
    const result = await deps.ssh.test(id, (body as HostTestRequest).resetHostKey === true);
    if (previous !== undefined && previous.dir !== result.host.dir) await deps.onHostChanged?.(id);
    return { ok: result.ok, message: result.message, host: hostView(result.host) };
  });
}
