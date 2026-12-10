import { chmodSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ProviderId, ServerEvent } from "@pibot/protocol";
import type { ServerConfig } from "../config.js";
export { InstanceLockError, isInstanceLockStale, readInstanceLock, type InstanceLockInfo } from "./instance-lock.js";

type Core = typeof import("@pibot/core");
type Scheduler = InstanceType<Core["Scheduler"]>;

export interface StartServerOptions {
  config?: ServerConfig;
  /** CLI owns signal handling so it can keep the server in-process. */
  handleSignals?: boolean;
  /** Local-login mode: receives the one-time login link instead of the stdout line. */
  onReady?: (loginUrl: string) => void;
}

export interface StartedServer {
  url: string;
  close(): Promise<void>;
}

/** Runtime wiring: env -> core (pi sessions, policy, history, store) -> Fastify. */
export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  const [
    core,
    { backupDataDir },
    { describeError, HttpError },
    { attachmentToImage, readSecurity },
    { mergeSkillViews },
    { createPibotServer },
    { createBrandingService },
    { registerWebApp, webAppAvailable },
    { createUnattendedGuard, unattendedLimitNotice },
    { BAILIAN_PROVIDER_ID, chatBlocker, chatProviderIds, isProviderId, providerIsReady, providerMeta },
    { createAssembly },
    { createHelpers },
    { createJobs },
    { createRecovery },
    { createStorage, loadConfig },
    { LocalLoginToken },
  ] = await Promise.all([
    import("@pibot/core"),
    import("../admin.js"),
    import("../errors.js"),
    import("../http-parse.js"),
    import("../routes-skills.js"),
    import("../server.js"),
    import("../branding.js"),
    import("../static.js"),
    import("../unattended.js"),
    import("../providers.js"),
    import("./assembly.js"),
    import("./helpers.js"),
    import("./jobs.js"),
    import("./recovery.js"),
    import("./storage.js"),
    import("../auth.js"),
  ]);
  const config = options.config ?? loadConfig();
  const localLogin = config.localLogin ? new LocalLoginToken() : undefined;
  const fakeModelEnabled = process.env["PIBOT_FAKE_MODEL"] === "1";
  const allowPrivateFetch = process.env["PIBOT_FETCH_ALLOW_PRIVATE"] === "1";
  const storage = createStorage({ core, config, fakeModelEnabled, allowPrivateFetch });
  // Record ownership before the next acquisition can fail. Every release runs, even when
  // another one rejects; failed startup and in-process shutdown use the same path.
  const cleanups: Array<() => void | Promise<void>> = [
    () => storage.instanceLock.release(),
    () => { if (storage.db.isOpen) storage.db.close(); },
    () => storage.ssh.close(),
    () => { for (const timer of storage.indexTimers.values()) clearTimeout(timer); },
  ];
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const errors: unknown[] = [];
      for (const release of [...cleanups].reverse()) {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, "server cleanup failed");
    })();
    return closing;
  };
  try {
    const providerReady = (id: ProviderId): boolean => {
      const apiKey = storage.secrets.getApiKey(id);
      return providerIsReady(id, { ...(apiKey !== undefined ? { apiKey } : {}), ...storage.providerExtras(id) });
    };
    const emitRef: { emit: (event: ServerEvent) => void } = { emit: () => undefined };
    const serverLogger: { info: (fields: Record<string, unknown>, msg: string) => void } = { info: () => undefined };
    let pool: ReturnType<typeof createAssembly>["pool"];
    let rooms: ReturnType<typeof createAssembly>["getRooms"] extends () => infer T ? T : never;
    const jobs = createJobs({ core, storage, emit: (event) => emitRef.emit(event), getPool: () => pool, getRooms: () => rooms });
    cleanups.push(() => jobs.jobRuntime.dispose());
    const helpers = createHelpers({ core, storage, store: storage.store, approvalGate: jobs.approvalGate, jobRuntime: jobs.jobRuntime, config, fakeModelEnabled, allowPrivateFetch });
    const askNotice: { current?: (botId: string, text: string) => void | Promise<void> } = {};
    const unattended = createUnattendedGuard({
      limit: () => readSecurity(storage.store).unattendedDailyRuns,
      now: Date.now,
      onLimit: (botId, limit) => void Promise.resolve(askNotice.current?.(botId, unattendedLimitNotice(limit))).catch(() => undefined),
    });
    const assembly = createAssembly({ core, storage, jobs, helpers, store: storage.store, emitRef, unattended, runLog: serverLogger });
    pool = assembly.pool;
    rooms = assembly.getRooms();
    cleanups.push(
      () => pool.disposeAll(),
      () => assembly.browserScreen.stop(),
      () => assembly.mcp.stopAll(),
      () => rooms?.stop(),
      () => assembly.scheduler.stop(),
    );
    // rooms.restore() runs after the server listens (see below): its resumed group rounds must
    // reach the owner over a live socket instead of broadcasting before one exists.
    const recovery = createRecovery({ core, storage, jobs, assembly, inboxRepo: jobs.inboxRepo });
    cleanups.push(() => recovery.stop());

    const webDir = process.env["PIBOT_WEB_DIR"] ?? fileURLToPath(new URL("../../../web/dist", import.meta.url));
    const branding = createBrandingService({
      dataDir: config.dataDir,
      webDir,
      ...(config.brand !== undefined ? { brand: config.brand } : {}),
      ...(config.minPasswordLength !== undefined ? { minPasswordLength: config.minPasswordLength } : {}),
    });
    const server = await createPibotServer({
      backup: (archivePath) => backupDataDir(config.dataDir, archivePath, storage.db),
      ...(storage.version !== undefined ? { version: storage.version } : {}),
      branding,
      ...(config.brand !== undefined ? { brand: config.brand } : {}),
      ...(config.minPasswordLength !== undefined ? { minPasswordLength: config.minPasswordLength } : {}),
      pool,
      bots: config.bots,
      dataDir: config.dataDir,
      workspaceDir: storage.workspaceDir,
      decideInbound: core.decideInbound,
      readHistory: assembly.readHistoryWithSenders,
      reactions: assembly.reactions,
      leaveNote: async (botId, text) => {
        const runtime = await pool.getOrCreate(botId);
        if (runtime.session.leaveNote === undefined) throw new Error("session cannot leave a note");
        await runtime.session.leaveNote(text, { customType: core.REACTION_NOTE_CUSTOM_TYPE });
      },
      busyMode: config.busyMode,
      trustProxy: config.trustProxy,
      trustedProxies: config.trustedProxies,
      store: storage.store,
      secrets: storage.secrets,
      listModels: () => {
        // pi's catalogue does not know pibot's own OpenAI-compatible slot.
        const ready = [...chatProviderIds(), "custom"].filter(providerReady);
        const custom = storage.providerExtras("custom");
        const bailian = storage.providerExtras(BAILIAN_PROVIDER_ID);
        const models = core.listChatModels({
          readyProviders: ready,
          ...(custom.baseUrl !== undefined && custom.model !== undefined ? { custom: { baseUrl: custom.baseUrl, modelId: custom.model, ...(custom.modelInfo === undefined ? {} : { modelInfo: custom.modelInfo }) } } : {}),
          ...(bailian.baseUrl !== undefined && bailian.model !== undefined ? { bailian: { baseUrl: bailian.baseUrl, modelId: bailian.model, ...(bailian.modelInfo === undefined ? {} : { modelInfo: bailian.modelInfo }) } } : {}),
          includeFake: fakeModelEnabled,
        });
        // pibot's Chinese labels win over pi's English names, so the picker groups read the same
        // as the settings page.
        return models.map((model) => (isProviderId(model.provider) ? { ...model, providerName: providerMeta(model.provider).name } : model));
      },
      chatReady: (botId) => {
        const bot = storage.store.bots.get(botId);
        const { fallbackModel, defaultModel } = storage.modelSettingsFromStore();
        return chatBlocker({
          botName: bot?.name,
          modelId: bot?.model ?? storage.defaultModel,
          defaultModel: defaultModel ?? storage.realDefaultModel,
          fallbackModel,
          ready: providerReady,
        });
      },
      defaultModel: storage.realDefaultModel,
      approvalGate: jobs.approvalGate,
      abortAsks: (botId) => assembly.asks.abortFor(botId),
      askUserGate: jobs.askUserGate,
      secretGate: jobs.secretGate,
      browser: { screen: assembly.browserScreen, handover: jobs.handoverGate },
      helperScreens: assembly.helperScreens,
      jobRuntime: jobs.jobRuntime,
      ssh: storage.ssh,
      inbox: jobs.inboxRepo,
      appendSessionNotice: (input) => core.appendSessionNotice({ botId: input.botId, dataDir: config.dataDir, text: input.text }),
      logger: !config.localLogin,
      ...(rooms !== undefined ? { rooms } : {}),
      mcp: assembly.mcp,
      wakeups: {
        list: async (botId) => core.pendingWakeups(await assembly.scheduler.list(botId)),
        cancel: async (_botId, wakeupId) => assembly.scheduler.cancel(wakeupId),
        create: async (botId, input) => {
          const note = input.note.trim();
          if (note === "") throw new HttpError(400, "validation", "note 不能为空");
          const at = input.at?.trim() ?? "";
          const inText = input.in?.trim() ?? "";
          if (at !== "" && inText !== "") throw new HttpError(400, "validation", "at 和 in 只能给一个");
          const when = at !== "" ? at : inText;
          if (when === "") throw new HttpError(400, "validation", "请提供 at 或 in");
          const name = input.name?.trim() ?? "";
          const added = await assembly.scheduler.add({ botId, when, note, ...(name !== "" ? { name } : {}), ...(input.every !== undefined && input.every !== "" ? { repeat: input.every } : {}), ...(input.days !== undefined && input.days !== "" ? { days: input.days } : {}), ...(input.paused !== undefined ? { paused: input.paused } : {}) });
          if (!added.ok) throw new HttpError(400, "validation", added.error);
          return core.timerToWakeupView(added.timer);
        },
        update: async (_botId, wakeupId, input) => {
          const patch: Parameters<Scheduler["update"]>[1] = {};
          if (input.note !== undefined) patch.note = input.note;
          const at = input.at?.trim() ?? "";
          const inText = input.in?.trim() ?? "";
          if (at !== "" && inText !== "") throw new HttpError(400, "validation", "at 和 in 只能给一个");
          if (at !== "") patch.when = at;
          else if (inText !== "") patch.when = inText;
          if (input.every !== undefined) patch.repeat = input.every === null || input.every.trim() === "" ? null : input.every;
          if (input.days !== undefined) patch.days = input.days === null || input.days.trim() === "" ? null : input.days;
          if (input.paused !== undefined) patch.paused = input.paused;
          if (input.name !== undefined) patch.name = input.name;
          const updated = await assembly.scheduler.update(wakeupId, patch);
          if (!updated.ok) {
            if (updated.notFound === true) return undefined;
            throw new HttpError(400, "validation", updated.error ?? "修改定时任务失败");
          }
          return updated.timer === undefined ? undefined : core.timerToWakeupView(updated.timer);
        },
        test: async (botId, wakeupId) => {
          const timer = await assembly.scheduler.get(wakeupId);
          if (timer === undefined || timer.botId !== botId || timer.status !== "pending") throw new HttpError(404, "not_found", "没有这条待处理的定时任务");
          void assembly.startRoutineJobRef.current(timer, { test: true }).catch((error: unknown) => jobs.showUnattendedFailure(botId, "试跑这一轮没有完成：", error));
          return core.timerToWakeupView(timer);
        },
      },
      skills: {
        list: () => mergeSkillViews(core.listSkills(storage.skillsDir), core.listSkills(core.BUILTIN_SKILLS_DIR)),
        // The list merges both directories, so opening a row looks in both, workspace first.
        read: (name) => {
          const workspace = core.readSkill(storage.skillsDir, name);
          if (workspace !== null) return workspace;
          const builtin = core.readSkill(core.BUILTIN_SKILLS_DIR, name);
          return builtin === null ? null : { ...builtin, builtin: true as const };
        },
        remove: (name) => core.deleteSkill(storage.skillsDir, name),
      },
      deliverExternalEvent: (botId, source, body) => {
        if (!unattended.take(botId)) throw new HttpError(429, "rate_limited", "今天的自动运行次数已用完，明天再试");
        void (async () => {
          try {
            const runtime = await pool.getOrCreate(botId);
            await runtime.session.notice?.("收到外部事件");
            await runtime.session.followUp(core.formatExternalEvent(source, body));
          } catch (error) {
            jobs.showUnattendedFailure(botId, "外部事件没能送达：", error);
          }
        })();
      },
      onEvent: (event) => {
        if (event.type === "turn.state" && event.state === "idle") {
          storage.scheduleSearchIndex(event.botId);
        } else if (event.type === "chat.reset") {
          storage.searchIndex.markBotArchived(event.botId);
        } else if (event.type === "message.end") {
          const message = event.message;
          if (message.roomId !== undefined && (message.role === "user" || message.role === "assistant") && message.text.trim() !== "") storage.searchIndex.upsert({ botId: message.botId, roomId: message.roomId, messageId: message.id, role: message.role, text: message.text, createdAt: message.createdAt });
        } else if (event.type === "room.reset" || event.type === "room.removed") {
          storage.searchIndex.markRoomArchived(event.roomId);
        }
      },
      ...(config.token !== undefined ? { token: config.token } : {}),
      ...(localLogin !== undefined ? { localLogin } : {}),
    });
    cleanups.push(() => server.close());
    // A forgotten catch must not take every bot offline: log it and keep serving.
    // Exceptions still crash (default); only rejections are survived.
    const onRejection = (reason: unknown): void => {
      server.app.log.error({ err: describeError(reason) }, "unhandled rejection");
    };
    process.on("unhandledRejection", onRejection);
    cleanups.push(() => { process.removeListener("unhandledRejection", onRejection); });
    emitRef.emit = (event) => server.broadcast(event);
    assembly.askBridge.deliver = (input) => input.reply === true || unattended.take(input.botId) ? server.deliverBotMessage(input) : Promise.reject(new Error("对方今天的自动运行次数已用完"));
    assembly.askBridge.notice = (botId, text) => server.noticeBot(botId, text);
    assembly.askBridge.stopPeers = (botId, peers) => server.stopAskPeers(botId, peers);
    assembly.askBridge.leaveNote = async (botId, text, attachments) => {
      const runtime = await pool.getOrCreate(botId);
      if (runtime.session.leaveNote === undefined) throw new Error("session cannot leave a note");
      const images = (attachments ?? []).map((attachment) => attachmentToImage(config.dataDir, attachment));
      await runtime.session.leaveNote(text, images.length === 0 ? undefined : { images });
    };
    askNotice.current = assembly.askBridge.notice;
    pool.subscribe((botId, event) => assembly.asks.observe(botId, event));
    await recovery.recoverAsks();
    serverLogger.info = (fields, msg) => server.app.log.info(fields, msg);
    const unknownJobs = jobs.jobRuntime.listUnknown?.() ?? [];
    recovery.reconcile(server, unknownJobs);
    server.telegram?.start();
    recovery.configureMcpRebuild(server);
    recovery.startMcp();
    await assembly.scheduler.start();
    if (webAppAvailable(webDir)) await registerWebApp(server.app, { webDir, branding });
    else server.app.log.warn({ webDir }, "web UI not built; serving the API only (run pnpm build)");
    const url = await server.listen({ port: config.port, host: config.host });
    storage.instanceLock.setUrl(url);
    // Now that HTTP/WS are up and events reach the owner, resume the rooms a restart interrupted.
    // restore() does not wait for the resumed rounds: a long reply must not keep pibot offline.
    if (rooms !== undefined) {
      void rooms.restore().catch((error: unknown) => {
        server.app.log.error({ err: describeError(error) }, "room restore failed");
      });
    }
    server.app.log.info({ url, ws: url.replace(/^http/, "ws") + "/ws", dataDir: config.dataDir, bots: storage.store.bots.list().map((bot) => bot.id + "(" + bot.name + ")"), auth: storage.store.owner.get() === undefined ? "setup-required" : "password", decideInbound: "core", searchBackfill: storage.backfill, migrationBackup: { status: storage.migrationBackup.status, ...(storage.migrationBackup.path !== undefined ? { path: storage.migrationBackup.path } : {}), fromVersion: storage.migrationBackup.fromVersion, pending: storage.migrationBackup.pending, removed: storage.migrationBackup.removed.length }, jobsMarkedUnknown: unknownJobs.length }, "BadBot server ready");
    // Big command outputs are spilled to the temp directory; a server up for weeks keeps them all.
    const sweepOutputs = (): void => {
      void core.sweepSpilledOutputs(Date.now()).then((removed) => {
        if (removed > 0) server.app.log.info({ removed }, "old spilled outputs removed");
      });
    };
    sweepOutputs();
    const outputSweep = setInterval(sweepOutputs, 24 * 60 * 60 * 1000);
    outputSweep.unref();
    cleanups.push(() => clearInterval(outputSweep));
    if (config.localLogin && localLogin !== undefined) {
      const loginUrl = `${url.replace(/\/$/, "")}/api/v1/local-login?token=${localLogin.token}`;
      const loginFile = `${config.dataDir}/local-login-url`;
      writeFileSync(loginFile, loginUrl + "\n", { mode: 0o600 });
      chmodSync(loginFile, 0o600);
      // In-process callers get the link directly; a parent process reads this line.
      if (options.onReady !== undefined) options.onReady(loginUrl);
      else process.stdout.write(`PIBOT_LOCAL_LOGIN_URL=${loginUrl}\n`);
    }
    const shutdown = (signal: string): void => {
      void close().then(() => process.exit(0)).catch(() => process.exit(1));
      if (!config.localLogin) server.app.log.info({ signal }, "shutting down");
    };
    if (options.handleSignals !== false) {
      const onInterrupt = (): void => shutdown("SIGINT");
      const onTerminate = (): void => shutdown("SIGTERM");
      process.once("SIGINT", onInterrupt);
      process.once("SIGTERM", onTerminate);
      cleanups.push(() => {
        process.removeListener("SIGINT", onInterrupt);
        process.removeListener("SIGTERM", onTerminate);
      });
    }
    if (options.handleSignals !== false && process.env["PIBOT_PARENT_STDIN"] === "1") {
      process.stdin.resume();
      const onStdinEnd = (): void => shutdown("stdin");
      process.stdin.once("end", onStdinEnd);
      process.stdin.once("close", onStdinEnd);
      cleanups.push(() => {
        process.stdin.removeListener("end", onStdinEnd);
        process.stdin.removeListener("close", onStdinEnd);
        process.stdin.pause();
      });
    }
    return { url, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      console.error("cleanup after failed server startup failed", cleanupError);
    }
    throw error;
  }
}
