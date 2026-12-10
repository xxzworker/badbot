import type { DatabaseSync } from "node:sqlite";
import type * as Core from "@pibot/core";
import type { FireBatch, Timer } from "@pibot/core";
import type { ServerEvent } from "@pibot/protocol";
import type { AppStoreLike, JobRuntimeLike, RoomHostLike } from "../contracts.js";
import type { BotEnvironment } from "./session-factory.js";

type CoreTool = NonNullable<Parameters<typeof import("@pibot/core")["createPiBotSession"]>[0]["tools"]>[number];

type JobRuntime = InstanceType<typeof import("@pibot/core").JobRuntime>;

interface ChildSession {
  prompt(text: string): Promise<string>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

interface UnattendedGuard {
  allowed(botId: string): boolean;
  take(botId: string): boolean;
}

interface RoutineDependencies {
  core: Pick<
    typeof import("@pibot/core"),
    | "SqliteTimerStore"
    | "Scheduler"
    | "parseRoomWakeupId"
    | "isInQuietHours"
    | "pendingWakeups"
    | "createWakeupTools"
    | "routineJobTitle"
    | "writeTimerLastResult"
    | "recordRoutineFailure"
    | "SUBAGENT_BACKGROUND_TIMEOUT_MS"
    | "settleAfterAbort"
    | "ROUTINE_CHILD_SYSTEM_PROMPT"
    | "composeRoutineUserPrompt"
    | "OWNER_USER_ID"
  >;
  db: DatabaseSync;
  store: AppStoreLike;
  getRooms: () => RoomHostLike | undefined;
  unattended: UnattendedGuard;
  emit: (event: ServerEvent) => void;
  showUnattendedFailure: (botId: string, prefix: string, error: unknown) => void;
  jobRuntime: JobRuntime;
  botEnvironment: (botId: string) => BotEnvironment;
  helperToolsFor: (env: BotEnvironment) => CoreTool[];
  openHelperChild: (
    env: BotEnvironment,
    input: {
      tools: CoreTool[];
      systemPrompt?: string;
      onProgress?: (text: string) => void;
    },
  ) => Promise<ChildSession>;
}

export function createRoutines(deps: RoutineDependencies) {
  const timerStore = new deps.core.SqliteTimerStore(deps.db, deps.core.OWNER_USER_ID);
  /** Routines whose run is still going: a run that outlasts the interval is not started twice. */
  const runningTimers = new Set<string>();
  const startRoutineJobRef: {
    current: (timer: Timer, opts?: { late?: boolean; test?: boolean }) => Promise<void>;
  } = {
    current: async () => {
      throw new Error("routine runner is not ready");
    },
  };
  const scheduler = new deps.core.Scheduler({
    store: timerStore,
    now: () => Date.now(),
    canFire: (botId) => {
      const roomTarget = deps.core.parseRoomWakeupId(botId);
      const realBotId = roomTarget?.botId ?? botId;
      if (roomTarget !== undefined) {
        const view = deps.getRooms()?.view(roomTarget.roomId);
        if (view === undefined || !view.memberIds.includes(realBotId)) return false;
        if (view.speakingBotIds.length > 0 || view.queue.length > 0) return false;
      }
      const bot = deps.store.bots.get(realBotId);
      if (bot?.quietHours !== null && bot?.quietHours !== undefined) {
        if (deps.core.isInQuietHours(bot.quietHours, new Date())) return false;
      }
      return deps.unattended.allowed(realBotId);
    },
    onFire: async (batch: FireBatch) => {
      const timer = batch.timers[0];
      if (timer === undefined) return;
      const roomTarget = deps.core.parseRoomWakeupId(batch.botId);
      const realBotId = roomTarget?.botId ?? batch.botId;
      if (runningTimers.has(timer.id)) {
        return "deferred";
      }
      if (!deps.unattended.take(realBotId)) {
        throw new Error("今天的自动运行次数已用完");
      }
      await startRoutineJobRef.current(timer, { late: batch.late });
      if (roomTarget === undefined) {
        deps.emit({
          type: "wakeup.update",
          botId: batch.botId,
          wakeups: deps.core.pendingWakeups(await scheduler.list(batch.botId)),
        });
      }
    },
    onGiveUp: (batch: FireBatch, error: unknown) => {
      if (deps.core.parseRoomWakeupId(batch.botId) !== undefined) {
        console.error("[pibot] room routine could not be started", error);
        return;
      }
      const notes = batch.timers.map((timer) => timer.note.trim()).filter((note) => note !== "");
      const label = notes.length === 0 ? "" : `（${notes.join("；")}）`;
      deps.showUnattendedFailure(batch.botId, `定时任务没能启动${label}：`, error);
    },
  });

  startRoutineJobRef.current = async (timer, opts) => {
    const roomTarget = deps.core.parseRoomWakeupId(timer.botId);
    const realBotId = roomTarget?.botId ?? timer.botId;
    const env = deps.botEnvironment(realBotId);
    const tools = deps.helperToolsFor(env);
    tools.push(
      ...deps.core.createWakeupTools({
        botId: timer.botId,
        add: (input) => scheduler.add(input),
        cancel: (id) => scheduler.cancel(id),
        list: (id) => scheduler.list(id),
        get: (id) => scheduler.get(id),
        update: (id, input) => scheduler.update(id, input),
        selfOnlyId: timer.id,
        onChange: (wakeups) => {
          if (roomTarget === undefined) {
            deps.emit({ type: "wakeup.update", botId: realBotId, wakeups });
          }
        },
      }),
    );
    runningTimers.add(timer.id);
    const run = async (signal: AbortSignal, report: (text: string) => void): Promise<{ status: "succeeded" | "failed" | "cancelled"; text: string }> => {
      const child = await deps.openHelperChild(env, {
        systemPrompt: deps.core.ROUTINE_CHILD_SYSTEM_PROMPT,
        tools,
        onProgress: (text) => {
          const label = text.trim();
          if (label !== "") report(label);
        },
      });
      // Timeout and stop both abort the child; the prompt is given up if it ignores that.
      const halt = new AbortController();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        halt.abort();
      }, deps.core.SUBAGENT_BACKGROUND_TIMEOUT_MS);
      const onAbort = (): void => halt.abort();
      halt.signal.addEventListener("abort", () => void child.abort(), { once: true });
      signal.addEventListener("abort", onAbort);
      if (signal.aborted) halt.abort();
      const timeoutError = (): Error =>
        new Error(`超过 ${String(Math.max(1, Math.round(deps.core.SUBAGENT_BACKGROUND_TIMEOUT_MS / 60_000)))} 分钟没做完，已停止`);
      try {
        const text = await deps.core.settleAfterAbort(
          child.prompt(
            deps.core.composeRoutineUserPrompt(timer, {
              ...(opts?.late === true ? { late: true, firedAt: Date.now() } : {}),
              ...(opts?.test === true ? { test: true } : {}),
            }),
          ),
          halt.signal,
        );
        // A child cut off by the timeout may still return what it had: that is not a finished run.
        if (timedOut) throw timeoutError();
        await deps.core.writeTimerLastResult(timerStore, timer.id, text);
        if (roomTarget === undefined) {
          deps.emit({
            type: "wakeup.update",
            botId: realBotId,
            wakeups: deps.core.pendingWakeups(await scheduler.list(realBotId)),
          });
        }
        return { status: "succeeded" as const, text };
      } catch (caught) {
        const error = timedOut ? timeoutError() : caught;
        if (signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          await deps.core.writeTimerLastResult(timerStore, timer.id, message);
          return { status: "cancelled" as const, text: message };
        }
        const failure = await deps.core.recordRoutineFailure(timerStore, timer.id, error);
        if (failure.pauseNotice !== undefined) {
          deps.showUnattendedFailure(realBotId, "", failure.pauseNotice);
          if (roomTarget === undefined) {
            deps.emit({
              type: "wakeup.update",
              botId: realBotId,
              wakeups: deps.core.pendingWakeups(await scheduler.list(realBotId)),
            });
          }
        }
        return { status: "failed" as const, text: failure.text };
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        await child.dispose();
      }
    };
    try {
      await deps.jobRuntime.startTask(
        realBotId,
        "agent",
        deps.core.routineJobTitle(timer),
        async (signal, report) => {
          try {
            return await run(signal, report);
          } finally {
            runningTimers.delete(timer.id);
          }
        },
        {
          routine: true,
          timerId: timer.id,
          ...(roomTarget === undefined ? {} : { roomId: roomTarget.roomId }),
        },
      );
    } catch (error) {
      runningTimers.delete(timer.id);
      throw error;
    }
  };

  return { scheduler, startRoutineJobRef };
}
