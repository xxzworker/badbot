import * as core from "@pibot/core";
import { API_BASE, type Attachment, type ServerEvent } from "@pibot/protocol";
import { join } from "node:path";
import { describeError } from "../errors.js";
import { attachmentToImage } from "../http-parse.js";
import { createPersistedBot } from "../bot-creation.js";
import { upgradeBrowserWhitelist } from "../routes-mcp.js";
import { createBrowserScreen, type BrowserScreen } from "../browser-display.js";
import { HelperScreens } from "../helper-screens.js";
import type { AppStoreLike, PromptImage, RoomHostLike, SessionPoolLike } from "../contracts.js";
import { createRoutines } from "./routines.js";
import { createSessionFactory, type BotEnvironment } from "./session-factory.js";
import type { HelpersRuntime, CoreTool } from "./helpers.js";
import type { JobsRuntime } from "./jobs.js";
import type { StorageRuntime } from "./storage.js";

export interface AssemblyDependencies {
  core: typeof core;
  storage: StorageRuntime;
  jobs: JobsRuntime;
  helpers: HelpersRuntime;
  store: AppStoreLike;
  emitRef: { emit: (event: ServerEvent) => void };
  unattended: { allowed(botId: string): boolean; take(botId: string): boolean };
  runLog: { info(fields: Record<string, unknown>, message: string): void };
}

export interface AssemblyRuntime {
  pool: SessionPoolLike;
  getRooms(): RoomHostLike | undefined;
  asks: core.AskBotRuntime;
  askBridge: {
    deliver?: (input: {
      botId: string;
      text: string;
      fromBotId: string;
      attachments?: Attachment[];
      reply?: boolean;
    }) => Promise<void>;
    notice?: (botId: string, text: string) => void | Promise<void>;
    leaveNote?: (botId: string, text: string, attachments?: Attachment[]) => Promise<void>;
    stopPeers?: (botId: string, peers: readonly string[]) => void;
  };
  reactions: InstanceType<typeof core.ReactionsRepo>;
  scheduler: ReturnType<typeof createRoutines>["scheduler"];
  startRoutineJobRef: ReturnType<typeof createRoutines>["startRoutineJobRef"];
  mcp: ReturnType<typeof core.createMcpManager>;
  browserScreen: BrowserScreen;
  helperScreens: HelperScreens;
  mcpApprovalGate: core.TaskGrantGate;
  mcpRebuild: { run: () => Promise<void> };
  readHistoryWithSenders: (query: Parameters<typeof core.readHistory>[0]) => ReturnType<typeof core.readHistory>;
}

export function createAssembly(deps: AssemblyDependencies): AssemblyRuntime {
  const { core: runtimeCore, storage, jobs, helpers, store, emitRef, unattended, runLog } = deps;
  const { config, db, workspaceDir, skillsDir, fakeModelEnabled, secrets, approvalGate, askUserGate, secretGate, jobRuntime, ssh } = {
    config: storage.config,
    db: storage.db,
    workspaceDir: storage.workspaceDir,
    skillsDir: storage.skillsDir,
    fakeModelEnabled: storage.fakeModelEnabled,
    secrets: storage.secrets,
    approvalGate: jobs.approvalGate,
    askUserGate: jobs.askUserGate,
    secretGate: jobs.secretGate,
    jobRuntime: jobs.jobRuntime,
    ssh: storage.ssh,
  };
  let pool: SessionPoolLike;
  let rooms: RoomHostLike | undefined;
  const mcpRebuild: { run: () => Promise<void> } = { run: async () => undefined };
  const mcpApprovalGate = jobs.mcpApprovalGate;
  const browserScreen = createBrowserScreen({
    enabled: process.env["PIBOT_BROWSER_SCREEN"] !== "0",
    log: (message) => console.warn(`[pibot] ${message}`),
    outputDir: join(config.dataDir, "browser-output"),
  });
  const helperScreens = new HelperScreens();
  const mcp = runtimeCore.createMcpManager({
    cwd: workspaceDir,
    launchFor: (config) => browserScreen.launchFor(config),
    load: () => upgradeBrowserWhitelist(runtimeCore.parseStoredMcpServers(store.settings.get(runtimeCore.MCP_SETTINGS_KEY))),
    save: (servers) => {
      store.settings.set(runtimeCore.MCP_SETTINGS_KEY, servers);
    },
    getEnv: (name) => secrets.getMcpEnv(name),
    setEnv: (name, env) => {
      secrets.setMcpEnv(name, env);
    },
    deleteEnv: (name) => {
      secrets.deleteMcpEnv(name);
    },
    writeMedia: (fileName, bytes, mimeType) => storage.writeMediaFile(fileName, bytes, mimeType),
    approvalGate: mcpApprovalGate,
    onCatalogChanged: () => {
      void mcpRebuild.run();
    },
  });
  const askBridge: AssemblyRuntime["askBridge"] = {};
  const readHistoryWithSenders = (query: Parameters<typeof runtimeCore.readHistory>[0]): ReturnType<typeof runtimeCore.readHistory> => {
    const page = runtimeCore.readHistory(query);
    const bots = store.bots.list();
    const idOf = (key: string): string | undefined =>
      bots.find((bot) => bot.id === key)?.id ?? bots.find((bot) => bot.name === key)?.id;
    return {
      ...page,
      messages: page.messages.map((message) => {
        if (message.origin !== "bot") return message;
        const key = message.fromBotId ?? runtimeCore.botMessageSenderName(message.text);
        const fromBotId = key === undefined ? undefined : idOf(key);
        return fromBotId === undefined || fromBotId === message.fromBotId ? message : { ...message, fromBotId };
      }),
    };
  };
  const { scheduler, startRoutineJobRef } = createRoutines({
    core: runtimeCore,
    db,
    store,
    getRooms: () => rooms,
    unattended,
    emit: (event) => emitRef.emit(event),
    showUnattendedFailure: jobs.showUnattendedFailure,
    jobRuntime,
    botEnvironment: helpers.botEnvironment,
    helperToolsFor: (env) => helpers.helperToolsFor(env),
    openHelperChild: helpers.openHelperChild,
  });
  const asks = runtimeCore.createAskBotRuntime({
    dataDir: config.dataDir,
    listBots: () =>
      store.bots.list().map((bot) => ({
        id: bot.id,
        name: bot.name,
        ...(bot.persona.trim() === "" ? {} : { description: bot.persona }),
      })),
    deliver: (input) => askBridge.deliver?.(input) ?? Promise.reject(new Error("ask bridge is not ready")),
    deliverToRoom: (input) =>
      rooms?.followUp(input.roomId, input.botId, input.text) ?? Promise.reject(new Error("group chat is not ready")),
    notice: (botId, text) => askBridge.notice?.(botId, text),
    leaveNote: (botId, text, attachments) =>
      askBridge.leaveNote?.(botId, text, attachments) ?? Promise.reject(new Error("ask bridge is not ready")),
    media: {
      cwd: workspaceDir,
      mediaDir: join(config.dataDir, "media"),
      mediaUrl: (fileName) => `${API_BASE}/media/${fileName}`,
    },
    onStatus: (botId, activity) => {
      emitRef.emit({ type: "bot.activity", botId, activity });
    },
    isBusy: (botId) => pool.get(botId)?.session.isRunning === true,
  });
  jobs.setAskRuntime(asks);
  const reactions = new runtimeCore.ReactionsRepo(db);
  const createBotSession = createSessionFactory({
    core: runtimeCore,
    db,
    dataDir: config.dataDir,
    workspaceDir,
    skillsDir,
    fakeModelEnabled,
    store,
    secrets,
    approvalGate,
    askUserGate,
    secretGate,
    handoverGate: jobs.handoverGate,
    browserScreenReady: () => browserScreen.display() !== undefined,
    helperScreens,
    emit: (event) => emitRef.emit(event),
    runLog,
    getPool: () => pool,
    getRooms: () => rooms,
    asks,
    askBridge,
    reactions,
    jobRuntime,
    scheduler,
    mcp,
    mcpApprovalGate,
    ssh,
    sshExec: (id, command, options) => ssh.exec(id, command, options),
    contextBudgetTokens: config.contextBudgetTokens,
    hostList: helpers.hostList,
    getBotEnvironment: helpers.botEnvironment,
    createBot: async (input) => {
      const bot = await createPersistedBot(
        {
          store,
          now: Date.now,
          defaultModel: () => storage.modelSettingsFromStore().defaultModel ?? storage.defaultModel,
          getRuntime: (botId) => pool.get(botId),
          broadcast: (event) => emitRef.emit(event),
        },
        input,
      );
      return { id: bot.id, name: bot.name };
    },
    createWebToolsForBot: helpers.createWebToolsForBot,
    createShellToolsForBot: helpers.createShellToolsForBot,
    helperToolsFor: helpers.helperToolsFor,
    openHelperChild: helpers.openHelperChild,
    providerExtras: (id) => {
      const extras = storage.providerExtras(id);
      return { ...(extras.baseUrl !== undefined ? { baseUrl: extras.baseUrl } : {}), ...(extras.model !== undefined ? { model: extras.model } : {}) };
    },
    endpointConfig: storage.endpointConfig,
    getModelSettings: storage.modelSettingsFromStore,
    recordUsage: helpers.recordUsage,
    writeMedia: (fileName, bytes, mimeType) => storage.writeMediaFile(fileName, bytes, mimeType),
  });
  pool = runtimeCore.createSessionPool({
    activeJobs: (botId) => jobRuntime.activeJobs(botId),
    createSession: (botId) => createBotSession(botId),
    idleTimeoutMs: config.sessionIdleMinutes * 60 * 1000,
    hasQueuedInbox: (botId) => jobs.inboxRepo.listPending(botId).length > 0,
    hasPendingApproval: (botId) => jobs.approvalsRepo.listPending().some((approval) => approval.botId === botId),
    isSpeakingInRoom: (botId) => rooms?.listViews().some((room) => room.speakingBotIds.includes(botId)) ?? false,
    onEviction: (botId) => console.info({ botId }, "session evicted"),
  });
  rooms = runtimeCore.createRoomRuntime({
    repo: new runtimeCore.RoomsRepo(db),
    jobs: jobs.jobsRepo,
    bots: store.bots,
    dataDir: config.dataDir,
    broadcast: (event) => emitRef.emit(event),
    createMemberSession: async (roomId, botId) => {
      const listeners = new Set<(event: ServerEvent) => void>();
      const roomImages = (attachments: Attachment[] | undefined): PromptImage[] | undefined => {
        const images = (attachments ?? []).flatMap((attachment) => {
          if (attachment.kind !== "image") return [];
          try {
            return [attachmentToImage(config.dataDir, attachment)];
          } catch (error) {
            console.warn("[pibot] room image unavailable", roomId, botId, attachment.url, describeError(error));
            return [];
          }
        });
        return images.length > 0 ? images : undefined;
      };
      return {
        botId,
        prompt: async (text, options) => {
          const { session } = await pool.getOrCreate(botId);
          const off = session.subscribe((event) => {
            if (runtimeCore.eventRoomId(event) !== roomId) return;
            for (const listener of listeners) listener(event);
          });
          const images = roomImages(options?.attachments);
          try {
            await session.prompt(text, {
              roomId,
              ...(images !== undefined ? { images } : {}),
              ...(options?.attachments !== undefined ? { attachments: options.attachments } : {}),
            });
          } finally {
            off();
          }
        },
        abort: async () => {
          const session = pool.get(botId)?.session;
          if (session === undefined) return;
          // The shared session may be running another room's turn, or the owner's private one:
          // stopping this room must not end it. A turn of this room that is still queued behind
          // it is marked instead, so it never calls the model once its place comes up.
          core.stopWaitingRoomTurn(botId, roomId);
          if (core.roomTurnFor(botId) === roomId) await session.abort();
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        dispose: async () => undefined,
      };
    },
    retainMemberSessions: true,
    memberSignature: (botId) => JSON.stringify([store.bots.get(botId) ?? null, runtimeCore.renderMemorySnapshot(db, botId, config.dataDir)]),
  });
  return {
    pool,
    getRooms: () => rooms,
    asks,
    askBridge,
    reactions,
    scheduler,
    startRoutineJobRef,
    mcp,
    browserScreen,
    helperScreens,
    mcpApprovalGate,
    mcpRebuild,
    readHistoryWithSenders,
  };
}

