import type { FastifyInstance } from "fastify";
import { type SkillListResult, type SkillView } from "@pibot/protocol";
import { HttpError } from "./errors.js";
import type { HttpDeps } from "./http-deps.js";
import { requirePrincipal } from "./auth-http.js";

export function mergeSkillViews(workspace: SkillView[], builtin: SkillView[]): SkillView[] {
  const workspaceByName = [...workspace].sort((a, b) => a.name.localeCompare(b.name));
  const builtinByName = [...builtin].sort((a, b) => a.name.localeCompare(b.name));
  const workspaceNames = new Set(workspaceByName.map((skill) => skill.name));
  return [
    ...workspaceByName,
    ...builtinByName
      .filter((skill) => !workspaceNames.has(skill.name))
      .map((skill) => ({ ...skill, builtin: true as const })),
  ];
}

export function registerSkillRoutes(api: FastifyInstance, deps: HttpDeps): void {
  api.get("/skills", async (request) => {
    requirePrincipal(deps, request);
    const result: SkillListResult = { skills: deps.skills?.list() ?? [] };
    return result;
  });

  api.get("/skills/:name", async (request) => {
    requirePrincipal(deps, request);
    const name = (request.params as { name: string }).name;
    const skill = deps.skills?.read(name);
    if (skill === null || skill === undefined) throw new HttpError(404, "not_found", `未找到技能：${name}`);
    return skill;
  });

  api.delete("/skills/:name", async (request, reply) => {
    requirePrincipal(deps, request);
    const name = (request.params as { name: string }).name;
    if (deps.skills?.remove(name) !== true) {
throw new HttpError(404, "not_found", `未找到技能：${name}`);
    }
    return reply.code(204).send();
  });
}
