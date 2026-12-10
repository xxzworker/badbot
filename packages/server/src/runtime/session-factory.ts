import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { HostProfile } from "@pibot/protocol";
import type { Scheduler as CoreScheduler, SshManager } from "@pibot/core";
import { abortable, BAILIAN_PROVIDER_ID, DEFAULT_SUBAGENT_ROLE, isPaymentUrl } from "@pibot/core";
import {
  API_BASE,
  BROWSER_SCREEN_ID,
  BROWSER_SCREEN_VNC_PATH,
  type Attachment,
  type BotConfigView,
  type HostView,
  type CreateRoomRequest,
  type ModelSettings,
  type PlanItem,
  type RoomConfigView,
  type ProviderId,
  type ProviderModelInfo,
  type HelperScreenView,
  type ServerEvent,
  type SubagentActivityView,
  type UpdateRoomRequest,
} from "@pibot/protocol";
import { channelRepliesToPhone } from "../channels/enabled.js";
import type { HelperScreen, HelperScreens } from "../helper-screens.js";
import { toBotView } from "../http-parse.js";
import { isProviderId } from "../providers.js";
import type { BotContextMessage, BrowserHandoverGate, CreateBotToolInput, CreatedBotToolResult, McpCallHooks, SubagentEffort, TaskGrantGate } from "@pibot/core";
import type {
  AppStoreLike,
  ApprovalControllerLike,
  AssistantUsageLike,
  AskUserControllerLike,
  BotSessionLike,
  JobRuntimeLike,
  ReactionsRepoLike,
  RoomHostLike,
  SecretRequestControllerLike,
  SessionPoolLike,
} from "../contracts.js";

export interface BotEnvironment {
  botId: string;
  bot: BotConfigView | undefined;
  model: string;
  machine: HostView | undefined;
  caps: BotConfigView["capabilities"];
  remoteMachine: { id: string; name: string; dir: string; ssh: SshManager } | undefined;
  cwd: string;
}

export type BackgroundStarter = (input: { command: string; title: string; host?: string }) => Promise<string>;

type ForegroundHandOff = import("@pibot/core").ForegroundHandOff;

interface SubagentChild {
  prompt(text: string): Promise<string>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
  steer?(text: string): Promise<void>;
}

type JobRuntime = InstanceType<typeof import("@pibot/core").JobRuntime>;

type Scheduler = Pick<CoreScheduler, "add" | "cancel" | "list" | "get" | "update">;

type CoreTool = NonNullable<Parameters<typeof import("@pibot/core")["createPiBotSession"]>[0]["tools"]>[number];

interface AskBotRuntime {
  createTool(botId: string): unknown;
  cancelSent(id: string): string[];
  listOpen(botId: string): Array<{ targetName: string; createdAt: number }>;
}

interface AskBridge {
  stopPeers?(botId: string, peers: readonly string[]): void;
}

interface Secrets {
  getApiKey(id: string): string | undefined;
  getSiteSecret(key: string): { value: string; site: string | undefined } | undefined;
}

interface McpRuntime {
  list(): Array<{ name: string; enabled: boolean }>;
  toolDefinitions(botId: string, options?: { redact?: (text: string) => string } & McpCallHooks): CoreTool[];
  callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    isError?: boolean;
  }>;
}

interface RunLog {
  info(fields: Record<string, unknown>, message: string): void;
}

interface SessionFactoryDependencies {
  core: Pick<
    typeof import("@pibot/core"),
    | "createUpdatePlanTool"
    | "createMessageUserTool"
    | "createReactTool"
    | "createAskUserTool"
    | "createRequestSecretTool"
    | "createMessageRoomTool"
    | "createRoomAdminTools"
    | "createUpdateSelfTool"
    | "createCreateBotTool"
    | "backgroundStarter"
    | "foregroundHandOff"
    | "createSshTool"
    | "createWatchVideoTool"
    | "createGenerateImageTool"
    | "readImageReference"
    | "localDateOf"
    | "createWakeupTools"
    | "createJobTools"
    | "createAttachFileTool"
    | "createSubagentTools"
    | "createBrowserSecureFill"
    | "createDesktopTool"
    | "createTaskGrant"
    | "createBrowserTaskApproval"
    | "createBrowserTabLedger"
    | "browserFrame"
    | "createHandOverBrowserTool"
    | "skillSelectionFilter"
    | "readSkillSelection"
    | "createPiBotSession"
    | "DEFAULT_SYSTEM_PROMPT"
    | "buildSystemPrompt"
    | "AGENT_RUNTIME_PROMPT_SECTIONS"
    | "CODING_PROMPT_SECTION"
    | "remoteHostsPromptSection"
    | "SUBAGENT_PROMPT_SECTION"
    | "CREATE_BOT_PROMPT_SECTION"
    | "MESSAGE_USER_PROMPT_SECTION"
    | "MESSAGE_ROOM_PROMPT_SECTION"
    | "REACT_PROMPT_SECTION"
    | "CHANNEL_REPLY_PROMPT_SECTION"
    | "ASK_USER_PROMPT_SECTION"
    | "REQUEST_SECRET_PROMPT_SECTION"
    | "ASK_BOT_PROMPT_SECTION"
    | "SKILLS_PROMPT_SECTION"
    | "BUILTIN_SKILLS_DIR"
    | "memoryPromptSections"
    | "renderMemorySnapshot"
    | "roomsPromptSection"
    | "teammatesPromptSection"
    | "memoryRefreshState"
    | "renderOpenWork"
    | "memoryToolsFor"
    | "createSearchTools"
    | "createUsageTool"
  >;
  db: DatabaseSync;
  dataDir: string;
  workspaceDir: string;
  skillsDir: string;
  fakeModelEnabled: boolean;
  store: AppStoreLike;
  secrets: Secrets;
  approvalGate: ApprovalControllerLike;
  askUserGate: AskUserControllerLike;
  secretGate: SecretRequestControllerLike;
  /** Browser helpers hand the browser to the owner through this, when the browser has a screen. */
  handoverGate: BrowserHandoverGate;
  browserScreenReady: () => boolean;
  /** Each helper run's latest frame, served to the owner while it works. */
  helperScreens: Pick<HelperScreens, "open">;
  emit: (event: ServerEvent) => void;
  runLog: RunLog;
  getPool: () => SessionPoolLike;
  getRooms: () => RoomHostLike | undefined;
  asks: AskBotRuntime;
  askBridge: AskBridge;
  reactions: ReactionsRepoLike;
  jobRuntime: JobRuntime;
  scheduler: Scheduler;
  mcp: McpRuntime;
  sshExec: (id: string, command: string, options: { timeout?: number; signal?: AbortSignal }) => Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number | null }>;
  contextBudgetTokens: number;
  mcpApprovalGate: TaskGrantGate;
  ssh: SshManager;
  hostList: () => Array<{ id: string; name: string; host: string; port: number; user: string; dir: string; profile?: HostProfile }>;
  getBotEnvironment: (botId: string) => BotEnvironment;
  createBot: (input: CreateBotToolInput) => CreatedBotToolResult | Promise<CreatedBotToolResult>;
  createWebToolsForBot: () => CoreTool[];
  createShellToolsForBot: (env: BotEnvironment, startBackground?: BackgroundStarter, handOff?: ForegroundHandOff) => CoreTool[];
  helperToolsFor: (env: BotEnvironment, webTools?: CoreTool[]) => CoreTool[];
  openHelperChild: (
    env: BotEnvironment,
    input: {
      tools: CoreTool[];
      systemPrompt?: string;
      role?: string;
      sessionFile?: string;
      parentContext?: readonly BotContextMessage[];
      effort?: SubagentEffort;
      onProgress?: (text: string) => void;
    },
  ) => Promise<SubagentChild>;
  providerExtras: (id: string) => { baseUrl?: string; model?: string; modelInfo?: ProviderModelInfo };
  endpointConfig: (id: ProviderId) => { baseUrl: string; apiKey?: string; model?: string } | undefined;
  getModelSettings: () => ModelSettings;
  recordUsage: (usage: AssistantUsageLike) => void;
  writeMedia: (fileName: string, bytes: Uint8Array, mimeType: string) => Attachment;
}

/**
 * A browser helper's side of the owner's turns (「我来」): its page-changing calls wait while the owner
 * holds the browser, the first one after a turn fails so the model looks again, and tabs opened during
 * a turn are the owner's. Tab syncs never reject (the ledger swallows a failed list).
 */
export function browserOwnerTurn(
  gate: BrowserHandoverGate,
  tabs: { sync(by: "task" | "owner"): Promise<void>; closeOwn(): Promise<void> },
  rememberTyped: (signal?: AbortSignal) => Promise<void>,
) {
  let seen = gate.ownerTurns;
  let typedTurn: number | undefined;
  let syncing = Promise.resolve();
  const detach = gate.onOwnerHold((held) => { syncing = syncing.then(() => tabs.sync(held ? "task" : "owner")); return syncing; });
  /** The owner holds the browser or had it since this helper last acted: its tab reads are not the task's. */
  const changed = (): boolean => gate.ownerTurns !== seen || gate.ownerHolds();
  const before = async (signal?: AbortSignal): Promise<void> => {
    await gate.waitForOwner(signal);
    await abortable(syncing, signal);
    await gate.waitForOwner(signal);
    if (gate.ownerTurns !== seen) {
      seen = gate.ownerTurns;
      throw new Error("主人刚在浏览器里操作过，页面可能变了。先看页面现在的样子（browser_snapshot），再决定下一步。");
    }
  };
  const beforeCall: NonNullable<McpCallHooks["before"]> = async ({ serverName, readOnly, toolName, args }, signal) => {
    // Navigation is approval-free in the manager, but still changes the page.
    const mutates = toolName === "browser_tabs" ? args["action"] !== "list" : !readOnly || ["browser_navigate", "browser_navigate_back", "browser_close"].includes(toolName);
    if (serverName === "browser" && mutates) await before(signal);
    // Page snapshots echo what the owner typed into a password field over the screen: learn it first,
    // once per task (a page may still hold one) and again after every owner turn.
    if (serverName === "browser" && (typedTurn !== gate.ownerTurns || gate.ownerHolds())) await learnTyped(signal);
  };
  /** Also after a helper's hand-over, which is not an owner turn. */
  const learnTyped = async (signal?: AbortSignal): Promise<void> => {
    typedTurn = gate.ownerTurns;
    await rememberTyped(signal);
  };
  return {
    changed, before, beforeCall, learnTyped,
    // The bot's reply waits on this, so it does not wait for the owner: while they hold the browser
    // the task's tabs stay open rather than closing a page under them.
    close: async (): Promise<void> => {
      detach();
      if (gate.ownerHolds()) return;
      await syncing;
      await tabs.closeOwn();
    },
  };
}

export function createSessionFactory(deps: SessionFactoryDependencies) {
  const { core } = deps;

  return function createBotSession(botId: string): Promise<import("@pibot/core").BotSession> {
    const env = deps.getBotEnvironment(botId);
    const bot = env.bot;
    const model = env.model;
    const sessionRef: { current: import("@pibot/core").BotSession | undefined } = { current: undefined };
    const planTool = core.createUpdatePlanTool({
      setItems: (_items: PlanItem[]) => undefined,
      getItems: () => sessionRef.current?.getPlan?.() ?? [],
    });
    const messageUserTool = core.createMessageUserTool();
    const reactTool = core.createReactTool({
      botId,
      chatTarget: () => sessionRef.current?.replyTarget?.(),
      roomTarget: (turnRoomId) => deps.getRooms()?.replyTarget(turnRoomId, botId),
      reactions: deps.reactions,
      emit: deps.emit,
    });
    const askUserTool = core.createAskUserTool({ botId, gate: deps.askUserGate });
    const requestSecretTool = core.createRequestSecretTool({ botId, gate: deps.secretGate });
    const askTool = deps.asks.createTool(botId);
    const localMedia =
      env.remoteMachine === undefined
        ? {
            cwd: deps.workspaceDir,
            mediaDir: join(deps.dataDir, "media"),
            mediaUrl: (fileName: string) => `${API_BASE}/media/${fileName}`,
          }
        : undefined;
    const messageRoomTool = core.createMessageRoomTool({
      listRooms: () =>
        (deps.getRooms()?.listConfigs() ?? [])
          .filter((room) => room.memberIds.includes(botId))
          .map((room) => ({ id: room.id, name: room.name })),
      post: (targetRoomId, text, attachments) => {
        const rooms = deps.getRooms();
        if (rooms === undefined) throw new Error("群聊还没准备好");
        rooms.postFromBot(targetRoomId, botId, text, attachments);
      },
      ...(localMedia !== undefined ? { media: localMedia } : {}),
    });
    const roomAdminTools = core.createRoomAdminTools({
      selfBotId: botId,
      listRooms: () => deps.getRooms()?.listConfigs() ?? [],
      listBots: () => deps.store.bots.list().map((item) => ({ id: item.id, name: item.name })),
      createRoom: (input: CreateRoomRequest) => {
        const rooms = deps.getRooms();
        if (rooms === undefined) throw new Error("群聊还没准备好");
        return rooms.create(input);
      },
      updateRoom: (id: string, patch: UpdateRoomRequest): RoomConfigView => {
        const rooms = deps.getRooms();
        if (rooms === undefined) throw new Error("群聊还没准备好");
        return rooms.update(id, patch);
      },
    });
    const updateSelfTool = core.createUpdateSelfTool({
      update: (patch) => {
        const updated = deps.store.bots.update(botId, { ...patch, updatedAt: Date.now() });
        if (updated === undefined) throw new Error("找不到这个助手");
        deps.emit({ type: "bot.update", bot: toBotView(updated, deps.getPool().get(botId)) });
        return { name: updated.name, avatar: updated.avatar };
      },
    });
    const createBotTool = core.createCreateBotTool({
      isOwnerTurn: () => sessionRef.current?.replyTarget?.() !== undefined,
      createBot: deps.createBot,
    });
    const startBackground = core.backgroundStarter(deps.jobRuntime, botId);
    const handOff = core.foregroundHandOff(deps.jobRuntime, botId, () => sessionRef.current?.ownerWaiting?.() === true);
    const sshTool = env.caps.shell
      ? core.createSshTool({
          botId,
          listHosts: deps.hostList,
          ssh: deps.ssh,
          local: { cwd: deps.workspaceDir, mediaDir: join(deps.dataDir, "media") },
          approvalGate: deps.approvalGate,
          startBackground,
          handOff,
        })
      : undefined;
    const webTools: CoreTool[] = env.caps.web ? deps.createWebToolsForBot() : [];
    const extraTools: CoreTool[] = [
      ...webTools,
      core.createWatchVideoTool({
        cwd: deps.workspaceDir,
        mediaDir: join(deps.dataDir, "media"),
        transcribe: { fetch, getConfig: () => deps.endpointConfig("transcribe"), fake: deps.fakeModelEnabled },
      }),
    ];
    if (env.caps.image) {
      extraTools.push(
        core.createGenerateImageTool({
          fetch,
          writeMedia: deps.writeMedia,
          getConfig: () => deps.endpointConfig("image"),
          onPictures: (imageModel, count) => {
            deps.store.usage.add({
              date: core.localDateOf(Date.now()),
              botId,
              model: imageModel,
              turns: 0,
              images: count,
            });
          },
          readReference: (reference) => core.readImageReference({ cwd: deps.workspaceDir, mediaDir: join(deps.dataDir, "media") }, reference),
          fake: deps.fakeModelEnabled,
        }),
      );
    }
    const modelSettings = deps.getModelSettings();
    // Refresh at each turn boundary, including sessions created or queued before a settings change.
    const thinkingLevel = bot?.thinkingLevel ?? modelSettings.thinkingLevel;
    const wakeupTools = core.createWakeupTools({
      botId,
      add: (input) => deps.scheduler.add(input),
      cancel: (id) => deps.scheduler.cancel(id),
      list: (id) => deps.scheduler.list(id),
      get: (id) => deps.scheduler.get(id),
      update: (id, input) => deps.scheduler.update(id, input),
      onChange: (wakeups) => {
        deps.emit({ type: "wakeup.update", botId, wakeups });
      },
    });
    const capabilityTools = env.caps.shell
      ? [
          ...deps.createShellToolsForBot(env, startBackground, handOff),
          ...(sshTool === undefined ? [] : [sshTool]),
          ...core.createJobTools(deps.jobRuntime, botId, {
            cancelSentAsks: (id) => {
              const peers = deps.asks.cancelSent(id);
              deps.askBridge.stopPeers?.(id, peers);
              return peers.map((peerId) => deps.store.bots.get(peerId)?.name ?? peerId);
            },
          }),
          ...(localMedia !== undefined ? [core.createAttachFileTool(localMedia)] : []),
        ]
      : [];
    const customExtras = deps.providerExtras("custom");
    const bailianExtras = deps.providerExtras(BAILIAN_PROVIDER_ID);
    const subagentTools = core.createSubagentTools({
      botId,
      dataDir: deps.dataDir,
      getParentContext: () => sessionRef.current?.getContextMessages?.() ?? [],
      getJob: (id) => {
        const job = deps.jobRuntime.get(id);
        return job === undefined ? undefined : { id: job.id, botId: job.botId, status: job.status };
      },
      startTask: (taskBotId, kind, title, run, options) => deps.jobRuntime.startTask(taskBotId, kind, title, run, options),
      onProgress: (text) => {
        const label = text.trim();
        if (label === "") return;
        deps.emit({
          type: "bot.activity",
          botId,
          activity: { kind: "tool", label: label.startsWith("正在") ? label : `子任务：${label.slice(0, 80)}`, since: Date.now() },
        });
      },
      browserReady: () => env.caps.mcp && deps.mcp.list().some((server) => server.name === "browser" && server.enabled),
      desktopReady: () => env.caps.shell && deps.hostList().length > 0,
      createChild: async (input) => {
        let noticeOf = (): string | undefined => undefined;
        /** What a browser or desktop helper sees, a frame per step, for the owner to watch. */
        let screen: HelperScreen | undefined;
        const activity = reportSubagentActivity({
          botId,
          role: input.role,
          emit: deps.emit,
          notice: () => noticeOf(),
          screen: () => screen?.view(),
        });
        /** The screen the child ended on, saved as chat media so the owner sees what it saw. */
        const lastScreen = async (): Promise<Attachment | undefined> => {
          const image = screen?.last();
          if (image === undefined) return undefined;
          return deps.writeMedia(`${String(Date.now())}-screen${image.mimeType === "image/jpeg" ? ".jpg" : ".png"}`, Buffer.from(image.data, "base64"), image.mimeType);
        };
        /** Runs once the child is done, after its last screen is saved. */
        let cleanup: (() => Promise<void>) | undefined;
        let tools: CoreTool[];
        if (input.role === "browser") {
          // The tabs this task opens are closed when it ends, so the next task does not see its pages.
          const tabs = core.createBrowserTabLedger({ call: (server, tool, args) => deps.mcp.callTool(server, tool, args) });
          // Tab ownership follows the owner's turns even while the model is thinking.
          const ownerTurn = browserOwnerTurn(deps.handoverGate, tabs, (signal) => secureFill.rememberPasswordFields(signal));
          await tabs.begin();
          cleanup = ownerTurn.close;
          const secureFill = core.createBrowserSecureFill({
            botId,
            getSecret: (key) => deps.secrets.getSiteSecret(key),
            call: (server, tool, args) => deps.mcp.callTool(server, tool, args),
            before: ownerTurn.before,
            approvalGate: deps.mcpApprovalGate,
          });
          // One card per site for this task instead of one per click.
          const scope = core.createBrowserTaskApproval({
            botId,
            task: input.task,
            gate: deps.mcpApprovalGate,
            call: (server, tool, args) => deps.mcp.callTool(server, tool, args),
          });
          const observe = (server: string, text: string, tool: string): void => {
            scope.observe(server, text);
            if (!ownerTurn.changed()) tabs.observe(server, text, tool);
          };
          // What the owner opens while holding the browser is the owner's, and stays open.
          const handoverGate: Pick<BrowserHandoverGate, "handOver"> = {
            handOver: async (handover) => {
              await tabs.sync("task");
              try {
                return await deps.handoverGate.handOver(handover);
              } finally {
                await tabs.sync("owner");
                await ownerTurn.learnTyped();
              }
            },
          };
          const browserScreen = deps.helperScreens.open(activity.id, {
            place: { id: BROWSER_SCREEN_ID, name: "浏览器" },
            stream: () => (deps.browserScreenReady() ? BROWSER_SCREEN_VNC_PATH : undefined),
            changed: activity.screenChanged,
          });
          screen = browserScreen;
          tools = [
            ...deps.helperToolsFor(env, webTools),
            ...deps.mcp.toolDefinitions(botId, {
              redact: secureFill.redact,
              before: ownerTurn.beforeCall,
              approve: scope.approve,
              observe,
              // After each browser call, before the model reads it, so a frame shows the step it ended.
              settled: async (server, result, signal) => {
                if (server !== "browser") return;
                const call = (name: string, tool: string, args: Record<string, unknown>, inner?: AbortSignal) => deps.mcp.callTool(name, tool, args, inner);
                const image = await core.browserFrame(scope.currentPage(), result, call, signal);
                if (image !== undefined) browserScreen.show(image);
              },
            }),
            secureFill.tool,
            ...(deps.browserScreenReady() ? [core.createHandOverBrowserTool({ botId, gate: handoverGate })] : []),
          ];
          noticeOf = () => pageNotice(scope.currentPage());
        } else if (input.role === "desktop") {
          // The computer is named by each desktop call, so the screen has no place until the first frame.
          const desktopScreen = deps.helperScreens.open(activity.id, { changed: activity.screenChanged });
          screen = desktopScreen;
          tools = [
            ...deps.helperToolsFor(env, webTools),
            core.createDesktopTool({
              botId,
              listHosts: deps.hostList,
              exec: (id, command, options) => deps.sshExec(id, command, options),
              grant: core.createTaskGrant({
                botId,
                task: input.task,
                gate: deps.mcpApprovalGate,
                describePlace: (place) => `在 ${place} 的桌面上操作`,
              }),
              onScreen: (image, host) => desktopScreen.show(image, { id: `host:${host.id}`, name: host.name }),
            }),
          ];
        } else {
          tools = [
            ...deps.helperToolsFor(env, webTools),
            ...((input.role === undefined || input.role === DEFAULT_SUBAGENT_ROLE) && env.caps.mcp
              ? deps.mcp.toolDefinitions(botId)
              : []),
          ];
        }
        const child = await deps.openHelperChild(env, {
          tools,
          onProgress: activity.onProgress(input.onProgress),
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.sessionFile === undefined ? {} : { sessionFile: input.sessionFile }),
          ...(input.parentContext === undefined ? {} : { parentContext: input.parentContext }),
          ...(input.effort === undefined ? {} : { effort: input.effort }),
        });
        const reporting = activity.started(child);
        if (cleanup !== undefined) {
          const release = cleanup;
          const dispose = reporting.dispose.bind(reporting);
          reporting.dispose = async () => {
            await release();
            await dispose();
          };
        }
        return screen === undefined ? reporting : Object.assign(reporting, { lastScreen });
      },
    });
    const useSkills = bot?.capabilities.shell === true;
    const skillFilter = core.skillSelectionFilter(
      core.readSkillSelection(deps.dataDir, botId),
      core.BUILTIN_SKILLS_DIR,
    );
    const repliesToPhone = channelRepliesToPhone(deps.store.settings, botId);
    return core.createPiBotSession({
      botId,
      dataDir: deps.dataDir,
      ...(useSkills ? { skillsDir: deps.skillsDir, builtinSkills: true, ...(skillFilter === undefined ? {} : { skillFilter }) } : {}),
      fallbackModel: modelSettings.fallbackModel,
      thinkingLevel,
      getThinkingLevel: () => deps.store.bots.get(botId)?.thinkingLevel ?? deps.getModelSettings().thinkingLevel,
      log: deps.runLog,
      ...(bot?.capabilities.shell === true ? { cwd: env.remoteMachine?.dir ?? deps.workspaceDir } : {}),
      attachmentPrompt: {
        dataDir: deps.dataDir,
        cwd: deps.workspaceDir,
        hasShell: bot?.capabilities.shell === true,
        remoteHost: env.remoteMachine !== undefined,
      },
      model,
      systemPrompt: core.buildSystemPrompt(core.DEFAULT_SYSTEM_PROMPT, bot?.persona ?? ""),
      promptSections: [
        ...core.AGENT_RUNTIME_PROMPT_SECTIONS,
        ...(bot?.capabilities.shell === true
          ? [
              env.remoteMachine === undefined
                ? `工作区：${deps.workspaceDir}。超过两分钟的工作用 bash 并设 background: true；危险命令会先请求用户确认。给用户做好的文件用 attach_file 附上；多个文件在同一条消息里一起附，只附最要紧的几个。`
                : `工作电脑：${env.remoteMachine.name}（${env.machine?.user}@${env.machine?.host}，目录 ${env.remoteMachine.dir}），读写文件和命令都在这台机器上执行，路径不要用 ~，搜索请用 bash。超过两分钟的工作用 bash 并设 background: true；危险命令会先请求用户确认。`,
              core.CODING_PROMPT_SECTION,
            ]
          : []),
        ...(bot?.capabilities.shell === true ? [core.remoteHostsPromptSection(deps.hostList())].filter((section) => section !== "") : []),
        ...(subagentTools.length > 0 ? [core.SUBAGENT_PROMPT_SECTION] : []),
        core.CREATE_BOT_PROMPT_SECTION,
        core.MESSAGE_USER_PROMPT_SECTION,
        core.MESSAGE_ROOM_PROMPT_SECTION,
        core.REACT_PROMPT_SECTION,
        ...(repliesToPhone ? [core.CHANNEL_REPLY_PROMPT_SECTION] : []),
        core.ASK_USER_PROMPT_SECTION,
        core.REQUEST_SECRET_PROMPT_SECTION,
        core.ASK_BOT_PROMPT_SECTION,
        ...(useSkills && env.remoteMachine === undefined ? [core.SKILLS_PROMPT_SECTION] : []),
      ],
      getVolatileSections: () => [
        ...core.memoryPromptSections(env.caps, () => core.renderMemorySnapshot(deps.db, botId, deps.dataDir)),
        // The ask_bot roster lives here, not in the tool description, so it rides the cache-friendly tail.
        core.teammatesPromptSection(
          botId,
          deps.store.bots.list().map((item) => ({
            id: item.id,
            name: item.name,
            ...(item.persona.trim() === "" ? {} : { description: item.persona }),
          })),
        ),
        core.roomsPromptSection(
          (deps.getRooms()?.listConfigs() ?? [])
            .filter((room) => room.memberIds.includes(botId))
            .map((room) => ({ id: room.id, name: room.name })),
        ),
      ],
      ...(env.caps.memory
        ? { getMemoryRefresh: () => core.memoryRefreshState(deps.db, botId, deps.dataDir) }
        : {}),
      getCompactionContext: () => {
        const current = deps.store.bots.get(botId);
        return {
          identity: [
            `名字：${current?.name ?? botId}`,
            ...(current === undefined || current.persona.trim() === "" ? [] : [current.persona.trim()]),
          ].join("\n"),
          ...(env.caps.memory ? { memory: core.renderMemorySnapshot(deps.db, botId, deps.dataDir) } : {}),
        };
      },
      getRuntimeContext: () => {
        const enabled = [
          ...(env.caps.web ? ["联网"] : []),
          ...(env.caps.image ? ["生图"] : []),
          ...(env.caps.shell ? ["文件与命令"] : []),
          ...(env.caps.mcp ? ["连接器"] : []),
          ...(env.caps.memory ? ["记忆"] : []),
        ];
        return `已开启：${enabled.length === 0 ? "无" : enabled.join("、")}`;
      },
      getOpenWork: () =>
        core.renderOpenWork({
          jobs: deps.jobRuntime.list(botId).filter((job) => job.status === "running").map((job) => ({ title: job.title, startedAt: job.startedAt })),
          asks: deps.asks.listOpen(botId),
          now: Date.now(),
        }),
      contextBudgetTokens:
        bot?.contextBudgetTokens ?? deps.getModelSettings().contextBudgetTokens ?? deps.contextBudgetTokens,
      tools: [
        planTool,
        ...wakeupTools,
        ...core.memoryToolsFor(env.caps, { store: deps.db, botId, dataDir: deps.dataDir }, "parent"),
        ...core.createSearchTools({ store: deps.db, botId }),
        core.createUsageTool({ usage: deps.store.usage }),
        ...extraTools,
        ...capabilityTools,
        ...subagentTools,
        ...roomAdminTools,
        updateSelfTool,
        createBotTool,
        messageUserTool,
        messageRoomTool,
        reactTool,
        askUserTool,
        requestSecretTool,
        askTool,
        ...(env.caps.mcp ? deps.mcp.toolDefinitions(botId) : []),
      ] as CoreTool[],
      getApiKey: (providerId) => (isProviderId(providerId) ? deps.secrets.getApiKey(providerId) : undefined),
      ...(customExtras.baseUrl !== undefined && customExtras.baseUrl.trim() !== ""
        ? { custom: { baseUrl: customExtras.baseUrl, modelId: customExtras.model ?? "default", ...(customExtras.modelInfo === undefined ? {} : { modelInfo: customExtras.modelInfo }) } }
        : {}),
      ...(bailianExtras.baseUrl !== undefined && bailianExtras.baseUrl.trim() !== ""
        ? { bailian: { baseUrl: bailianExtras.baseUrl, modelId: bailianExtras.model ?? "default", ...(bailianExtras.modelInfo === undefined ? {} : { modelInfo: bailianExtras.modelInfo }) } }
        : {}),
      onUsage: deps.recordUsage,
    }).then((session) => {
      sessionRef.current = session;
      return session;
    });
  };
}

/**
 * One helper run's live state as subagent.activity, the same for every role: started once the child
 * exists, a step per progress line, a screen report per new frame (same step), finished when it is
 * disposed (runChild disposes every child it made, whatever the outcome). `notice` and `screen` are
 * read at each report: the browser role's page check, and the screen a browser or desktop helper is on.
 */
export function reportSubagentActivity(options: {
  botId: string;
  role: string | undefined;
  emit: (event: ServerEvent) => void;
  notice: () => string | undefined;
  screen?: () => HelperScreenView | undefined;
}): {
  id: string;
  onProgress: (inner: ((text: string) => void) | undefined) => (text: string) => void;
  started: <T extends { dispose(): Promise<void> }>(child: T) => T;
  /** The helper's screen has a new frame; its step is the same. */
  screenChanged: () => void;
} {
  const id = randomUUID();
  let running = false;
  let lastStep: string | undefined;
  const report = (state: SubagentActivityView["state"], step?: string): void => {
    const notice = options.notice();
    const screen = options.screen?.();
    options.emit({
      type: "subagent.activity",
      id,
      botId: options.botId,
      role: options.role ?? DEFAULT_SUBAGENT_ROLE,
      state,
      ...(step === undefined ? {} : { step }),
      ...(notice === undefined ? {} : { notice }),
      ...(screen === undefined ? {} : { screen }),
      at: Date.now(),
    });
  };
  return {
    id,
    onProgress: (inner) => (text) => {
      inner?.(text);
      const step = text.trim();
      if (step === "") return;
      lastStep = step.slice(0, 80);
      report("step", lastStep);
    },
    started: (child) => {
      running = true;
      report("started");
      const dispose = child.dispose.bind(child);
      return Object.assign(child, {
        dispose: async () => {
          running = false;
          report("finished");
          await dispose();
        },
      });
    },
    screenChanged: () => {
      if (running) report("screen", lastStep);
    },
  };
}

/**
 * Sign-in pages: a whole path segment or host label is one of these words (/login, /users/sign_in,
 * auth.example.com), so an article about logging in is not one. Only a hint; the owner sees the page.
 */
const LOGIN_PARTS = new Set(["login", "log-in", "signin", "sign-in", "sign_in", "auth", "oauth", "sso", "passport"]);

/** What the owner should know about the page a browser helper is on; the UI shows it as given. */
export function pageNotice(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  if (isPaymentUrl(url)) return "付款页";
  const { hostname, pathname } = new URL(url);
  const parts = [...hostname.split("."), ...pathname.split("/")].map((part) => part.toLowerCase());
  return parts.some((part) => LOGIN_PARTS.has(part)) ? "登录页" : undefined;
}
