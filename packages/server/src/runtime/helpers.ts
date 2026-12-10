import { join } from "node:path";
import * as core from "@pibot/core";
import { BAILIAN_PROVIDER_ID } from "@pibot/core";
import type { AssistantUsage, SubagentChild } from "@pibot/core";
import type { HostProfile } from "@pibot/protocol";
import type { AppStoreLike, JobRuntimeLike } from "../contracts.js";
import { isProviderId } from "../providers.js";
import type { StorageRuntime } from "./storage.js";
import type { BotEnvironment } from "./session-factory.js";
import type { ApprovalGate } from "./jobs.js";

export type CoreTool = NonNullable<Parameters<typeof core.createPiBotSession>[0]["tools"]>[number];

export interface HelperDependencies {
  core: typeof core;
  storage: StorageRuntime;
  store: AppStoreLike;
  approvalGate: ApprovalGate;
  jobRuntime: JobRuntimeLike;
  config: StorageRuntime["config"];
  fakeModelEnabled: boolean;
  allowPrivateFetch: boolean;
}

export interface HelpersRuntime {
  hostList(): Array<{ id: string; name: string; host: string; port: number; user: string; dir: string; profile?: HostProfile }>;
  recordUsage(usage: AssistantUsage): void;
  botEnvironment(botId: string): BotEnvironment;
  createWebToolsForBot(): CoreTool[];
  createShellToolsForBot(
    env: BotEnvironment,
    startBackground?: (input: { command: string; title: string; host?: string }) => Promise<string>,
    handOff?: core.ForegroundHandOff,
  ): CoreTool[];
  helperToolsFor(env: BotEnvironment, webTools?: CoreTool[]): CoreTool[];
  openHelperChild(
    env: BotEnvironment,
    input: {
      tools: CoreTool[];
      systemPrompt?: string;
      role?: string;
      sessionFile?: string;
      parentContext?: readonly core.BotContextMessage[];
      effort?: core.SubagentEffort;
      onProgress?: (text: string) => void;
    },
  ): Promise<SubagentChild>;
}

export function createHelpers(deps: HelperDependencies): HelpersRuntime {
  const { core: runtimeCore, storage, store, approvalGate, config, fakeModelEnabled, allowPrivateFetch } = deps;
  const hostList = (): Array<{ id: string; name: string; host: string; port: number; user: string; dir: string; profile?: HostProfile }> =>
    storage.hosts.list().map((host) => ({
      id: host.id,
      name: host.name,
      host: host.host,
      port: host.port,
      user: host.user,
      dir: host.dir,
      ...(host.profile === undefined ? {} : { profile: host.profile }),
    }));
  const recordUsage = (usage: AssistantUsage): void => {
    store.usage.add({
      date: runtimeCore.localDateOf(Date.now()),
      botId: usage.botId,
      model: usage.model,
      turns: usage.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      costUsd: usage.costUsd,
    });
  };
  const botEnvironment = (botId: string): BotEnvironment => {
    const bot = store.bots.get(botId);
    const machine = bot?.machine === null || bot?.machine === undefined ? undefined : storage.hosts.get(bot.machine);
    const remoteMachine = machine === undefined
      ? undefined
      : { id: machine.id, name: machine.name, dir: machine.dir, ssh: storage.ssh };
    return {
      botId,
      bot,
      model: bot?.model ?? storage.defaultModel,
      machine,
      caps: bot?.capabilities ?? { web: true, image: true, shell: true, mcp: true, memory: true },
      remoteMachine,
      cwd: remoteMachine?.dir ?? storage.workspaceDir,
    };
  };
  const createWebToolsForBot = (): CoreTool[] =>
    runtimeCore.createWebTools({
      fetch,
      getSearchConfig: () => {
        const extras = storage.providerExtras("search");
        const apiKey = storage.secrets.getApiKey("search");
        const deepseekApiKey = storage.secrets.getApiKey("deepseek");
        return {
          ...(extras.engine !== undefined ? { engine: extras.engine } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(extras.baseUrl !== undefined ? { baseUrl: extras.baseUrl } : {}),
          ...(deepseekApiKey !== undefined ? { deepseekApiKey } : {}),
        };
      },
      ...(allowPrivateFetch ? {} : { fetchPublic: storage.publicFetch }),
      allowPrivate: allowPrivateFetch,
      offline: fakeModelEnabled,
    });
  const createShellToolsForBot = (
    env: BotEnvironment,
    startBackground?: (input: { command: string; title: string; host?: string }) => Promise<string>,
    handOff?: core.ForegroundHandOff,
  ): CoreTool[] =>
    runtimeCore.createShellToolDefinitions({
      botId: env.botId,
      cwd: env.cwd,
      approvalGate,
      dataDir: config.dataDir,
      ...(startBackground === undefined ? {} : { startBackground }),
      ...(handOff === undefined ? {} : { handOff }),
      ...(env.remoteMachine === undefined
        ? {}
        : { machine: env.remoteMachine, localReadDirs: [storage.skillsDir, runtimeCore.BUILTIN_SKILLS_DIR] }),
    });
  const helperToolsFor = (env: BotEnvironment, webTools: CoreTool[] = env.caps.web ? createWebToolsForBot() : []): CoreTool[] => [
    ...webTools,
    ...runtimeCore.memoryToolsFor(env.caps, { store: storage.db, botId: env.botId, dataDir: config.dataDir }, "child"),
    ...(env.caps.shell
      ? [
          ...createShellToolsForBot(env),
          runtimeCore.createSshTool({
            botId: env.botId,
            listHosts: hostList,
            ssh: storage.ssh,
            local: { cwd: storage.workspaceDir, mediaDir: join(config.dataDir, "media") },
            approvalGate,
          }),
        ]
      : []),
  ];
  const openHelperChild = (
    env: BotEnvironment,
    input: {
      tools: CoreTool[];
      systemPrompt?: string;
      role?: string;
      sessionFile?: string;
      parentContext?: readonly core.BotContextMessage[];
      effort?: core.SubagentEffort;
      onProgress?: (text: string) => void;
    },
  ): Promise<SubagentChild> => {
    const customExtras = storage.providerExtras("custom");
    const bailianExtras = storage.providerExtras(BAILIAN_PROVIDER_ID);
    return runtimeCore.createInProcessChildSession({
      botId: env.botId,
      dataDir: config.dataDir,
      cwd: env.cwd,
      model: env.model,
      thinkingLevel: storage.modelSettingsFromStore().subagentThinkingLevel,
      contextBudgetTokens:
        env.bot?.contextBudgetTokens ??
        storage.modelSettingsFromStore().contextBudgetTokens ??
        config.contextBudgetTokens,
      tools: input.tools,
      ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(input.sessionFile === undefined ? {} : { sessionFile: input.sessionFile }),
      ...(input.parentContext === undefined ? {} : { parentContext: input.parentContext }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
      getApiKey: (providerId) => (isProviderId(providerId) ? storage.secrets.getApiKey(providerId) : undefined),
      ...(customExtras.baseUrl !== undefined && customExtras.baseUrl.trim() !== ""
        ? { custom: { baseUrl: customExtras.baseUrl, modelId: customExtras.model ?? "default", ...(customExtras.modelInfo === undefined ? {} : { modelInfo: customExtras.modelInfo }) } }
        : {}),
      ...(bailianExtras.baseUrl !== undefined && bailianExtras.baseUrl.trim() !== ""
        ? { bailian: { baseUrl: bailianExtras.baseUrl, modelId: bailianExtras.model ?? "default", ...(bailianExtras.modelInfo === undefined ? {} : { modelInfo: bailianExtras.modelInfo }) } }
        : {}),
      onUsage: recordUsage,
    });
  };
  return {
    hostList,
    recordUsage,
    botEnvironment,
    createWebToolsForBot,
    createShellToolsForBot,
    helperToolsFor,
    openHelperChild,
  };
}

