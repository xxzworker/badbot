import Fastify, { type FastifyInstance } from "fastify";
import { API_BASE, type SkillView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError } from "./errors.js";
import { mergeSkillViews, registerSkillRoutes, type HttpDeps } from "./routes.js";

const workspaceSkill = (name: string): SkillView => ({
  name,
  description: `${name} workspace`,
  path: `${name}/SKILL.md`,
  updatedAt: 1,
});

const builtinSkill = (name: string): SkillView => ({
  name,
  description: `${name} builtin`,
  path: `${name}/SKILL.md`,
  updatedAt: 2,
});

const apps: FastifyInstance[] = [];

function start(skills: SkillView[], bodies: Record<string, string> = {}): { app: FastifyInstance; removed: string[] } {
  const removed: string[] = [];
  const deps = {
    envToken: "test-token",
    now: () => 1,
    skills: {
      list: () => skills,
      read: (name: string) => {
        const skill = skills.find((item) => item.name === name);
        const body = bodies[name];
        return skill === undefined || body === undefined ? null : { ...skill, body };
      },
      remove: (name: string) => {
        if (skills.some((skill) => skill.name === name && skill.builtin !== true)) {
          removed.push(name);
          return true;
        }
        return false;
      },
    },
  } as unknown as HttpDeps;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send(error.toBody());
    return reply.code(500).send({ code: "internal", message: "服务器内部错误" });
  });
  void app.register(
    async (api) => {
      registerSkillRoutes(api, deps);
    },
    { prefix: API_BASE },
  );
  apps.push(app);
  return { app, removed };
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe("skill routes", () => {
  it("orders workspace skills first and hides builtin name collisions", async () => {
    const skills = mergeSkillViews(
      [workspaceSkill("zeta"), workspaceSkill("shared")],
      [builtinSkill("alpha"), builtinSkill("shared"), builtinSkill("omega")],
    );
    const { app } = start(skills);
    await app.ready();

    const response = await app.inject({
      method: "GET",
      url: `${API_BASE}/skills`,
      headers: { authorization: "Bearer test-token" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().skills).toEqual([
      workspaceSkill("shared"),
      workspaceSkill("zeta"),
      { ...builtinSkill("alpha"), builtin: true },
      { ...builtinSkill("omega"), builtin: true },
    ]);
  });

  it("serves one skill's body, and 404 for a name it does not have", async () => {
    const { app } = start([workspaceSkill("nas-backup")], { "nas-backup": "---\nname: nas-backup\n---\n\n# 备份" });
    await app.ready();
    const headers = { authorization: "Bearer test-token" };

    const found = await app.inject({ method: "GET", url: `${API_BASE}/skills/nas-backup`, headers });
    expect(found.statusCode).toBe(200);
    expect(found.json().body).toContain("# 备份");

    const missing = await app.inject({ method: "GET", url: `${API_BASE}/skills/ghost`, headers });
    expect(missing.statusCode).toBe(404);
  });

  it("returns 404 and never removes a builtin", async () => {
    const { app, removed } = start([workspaceSkill("workspace"), { ...builtinSkill("builtin"), builtin: true }]);
    await app.ready();
    const headers = { authorization: "Bearer test-token" };

    const builtin = await app.inject({ method: "DELETE", url: `${API_BASE}/skills/builtin`, headers });
    expect(builtin.statusCode).toBe(404);
    expect(removed).toEqual([]);

    const workspace = await app.inject({ method: "DELETE", url: `${API_BASE}/skills/workspace`, headers });
    expect(workspace.statusCode).toBe(204);
    expect(removed).toEqual(["workspace"]);
  });
});
