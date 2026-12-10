import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostView } from "@pibot/protocol";
import type { AppStoreLike } from "./contracts.js";
import { registerHostRoutes, validateHostInput, type HostRouteDeps } from "./routes-hosts.js";

const makeHost = (id: string, dir = "~"): HostView => ({
  id,
  name: id,
  host: "example.com",
  port: 22,
  user: "alice",
  dir,
  hasOwnKey: false,
  status: "unknown",
});

interface HostStore {
  rows: Map<string, HostView>;
  bots: Array<{ machine?: string | null }>;
}

function harness(): { app: FastifyInstance; state: HostStore; ssh: HostRouteDeps["ssh"]; installs: string[] } {
  const state: HostStore = { rows: new Map(), bots: [] };
  const installs: string[] = [];
  const ssh: HostRouteDeps["ssh"] = {
    installKey: async (host, password) => {
      if (password === "wrong") throw new Error("密码不对");
      installs.push(`${host.user}@${host.host}`);
    },
    publicKey: async () => "ssh-ed25519 AAAA test",
    storePrivateKey: async (_id, value) => {
      if (value === "bad") throw new Error("invalid");
    },
    test: async (id) => {
      const old = state.rows.get(id) ?? makeHost(id);
      const host = { ...old, dir: "/home/dev", status: "ok" as const, fingerprint: "SHA256:test" };
      state.rows.set(id, host);
      return { ok: true, message: "连接成功", host };
    },
  };
  const store = {
    hosts: {
      list: () => [...state.rows.values()],
      get: (id: string) => state.rows.get(id),
      create: (input: { id: string; name: string; host: string; port?: number; user: string; dir?: string; hasOwnKey?: boolean }) => {
        const host: HostView = { ...makeHost(input.id, input.dir ?? "~"), ...input, port: input.port ?? 22, hasOwnKey: input.hasOwnKey === true };
        state.rows.set(input.id, host);
        return host;
      },
      update: (id: string, patch: Partial<HostView>) => {
        const old = state.rows.get(id);
        if (old === undefined) return undefined;
        const next = { ...old, ...patch };
        state.rows.set(id, next);
        return next;
      },
      delete: (id: string) => state.rows.delete(id),
    },
    bots: { list: () => state.bots },
  } as unknown as AppStoreLike;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const status = typeof (error as { statusCode?: unknown }).statusCode === "number" ? (error as { statusCode: number }).statusCode : 500;
    const message = error instanceof Error ? error.message : String(error);
    void reply.code(status).send({ message });
  });
  void registerHostRoutes(app, { store, ssh, now: () => 1 }, () => undefined);
  return { app, state, ssh, installs };
}

afterEach(() => vi.restoreAllMocks());

describe("remote host routes", () => {
  it("uses a one-time password to add pibot's key and never keeps it", async () => {
    const { app, state, installs } = harness();
    await app.ready();
    const wrong = await app.inject({ method: "POST", url: "/hosts", payload: { id: "h", name: "Host", host: "example.com", user: "alice", password: "wrong" } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toEqual({ message: "密码不对" });
    expect(state.rows.has("h")).toBe(false);
    const created = await app.inject({ method: "POST", url: "/hosts", payload: { id: "h", name: "Host", host: "example.com", user: "alice", password: "s3cret" } });
    expect(created.statusCode).toBe(201);
    expect(installs).toEqual(["alice@example.com"]);
    expect(created.body).not.toContain("s3cret");
    expect(JSON.stringify([...state.rows.values()])).not.toContain("s3cret");
    expect(created.json()).toMatchObject({ hasOwnKey: false });
  });

  it("validates host fields without accepting key material", () => {
    expect(() => validateHostInput({ id: "Bad ID", name: "x", host: "example.com", user: "alice" })).toThrow("机器 id");
    expect(() => validateHostInput({ id: "h", name: "x", host: "example.com", user: "alice", privateKey: 3 })).toThrow("私钥无效");
    const input = validateHostInput({ id: "h", name: "x", host: "example.com", user: "alice", dir: "~/a b" });
    expect(input.dir).toBe("~/a b");
  });

  it("supports CRUD, protects in-use hosts, and never returns a private key", async () => {
    const { app, state } = harness();
    await app.ready();
    const created = await app.inject({ method: "POST", url: "/hosts", payload: { id: "h", name: "Host", host: "example.com", user: "alice" } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).not.toHaveProperty("privateKeyPath");
    expect(created.json()).not.toHaveProperty("privateKey");
    const duplicate = await app.inject({ method: "POST", url: "/hosts", payload: { id: "h", name: "Host", host: "example.com", user: "alice" } });
    expect(duplicate.statusCode).toBe(409);
    const invalid = await app.inject({ method: "POST", url: "/hosts", payload: { id: "bad", name: "Host", host: "example.com", user: "alice", privateKey: "bad" } });
    expect(invalid.statusCode).toBe(400);
    const listed = await app.inject({ method: "GET", url: "/hosts" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().publicKey).toContain("ssh-ed25519");
    const missing = await app.inject({ method: "DELETE", url: "/hosts/nope" });
    expect(missing.statusCode).toBe(404);
    state.bots.push({ machine: "h" });
    const blocked = await app.inject({ method: "DELETE", url: "/hosts/h" });
    expect(blocked.statusCode).toBe(409);
    state.bots.length = 0;
    const removed = await app.inject({ method: "DELETE", url: "/hosts/h" });
    expect(removed.statusCode).toBe(204);
    await app.close();
  });

  it("goes through one other machine at most, and keeps a jump host while others use it", async () => {
    const { app, state } = harness();
    await app.ready();
    const post = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/hosts", payload: { host: "10.0.0.5", user: "alice", ...payload } });
    expect((await post({ id: "jump", name: "跳板" })).statusCode).toBe(201);
    const inner = await post({ id: "inner", name: "内网", via: "jump" });
    expect(inner.statusCode).toBe(201);
    expect(inner.json()).toMatchObject({ via: "jump" });
    expect((await post({ id: "self", name: "自己", via: "self" })).json()).toEqual({ message: "不能经由自己" });
    expect((await post({ id: "lost", name: "迷路", via: "nowhere" })).json()).toEqual({ message: "没有这台电脑：nowhere" });
    expect((await post({ id: "deep", name: "更深", via: "inner" })).json()).toEqual({ message: "内网 自己也要经由别的电脑，只支持经由一台" });
    const chain = await app.inject({ method: "PUT", url: "/hosts/jump", payload: { name: "跳板", host: "10.0.0.1", user: "alice", via: "deep" } });
    expect(chain.statusCode).toBe(400);
    const deleting = await app.inject({ method: "DELETE", url: "/hosts/jump" });
    expect(deleting.statusCode).toBe(409);
    expect(deleting.json()).toEqual({ message: "内网 经由这台电脑连接，先改掉它" });
    // An update that leaves via out keeps it; "" connects directly again.
    await app.inject({ method: "PUT", url: "/hosts/inner", payload: { name: "内网2" } });
    expect(state.rows.get("inner")?.via).toBe("jump");
    await app.inject({ method: "PUT", url: "/hosts/inner", payload: { via: "" } });
    expect((await app.inject({ method: "DELETE", url: "/hosts/jump" })).statusCode).toBe(204);
  });

  it("returns an empty public key when key generation is unavailable", async () => {
    const { app, ssh } = harness();
    vi.spyOn(ssh, "publicKey").mockRejectedValue(new Error("ssh-keygen missing"));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await app.ready();
    const response = await app.inject({ method: "GET", url: "/hosts" });
    expect(response.statusCode).toBe(200);
    expect(response.json().publicKey).toBe("");
    expect(error).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
