import * as core from "@pibot/core";
import type { ServerEvent, JobView } from "@pibot/protocol";
import type {
  AppStoreLike,
  ApprovalControllerLike,
  AskUserControllerLike,
  BotRuntimeLike,
  InboxRepoLike,
  RoomHostLike,
  SecretRequestControllerLike,
  SessionPoolLike,
} from "../contracts.js";
import { readSecurity } from "../http-parse.js";
import { roomTurnEmitter } from "../room-turn-event.js";
import { FileSecretsStore } from "../secrets.js";
import type { StorageRuntime } from "./storage.js";

type Core = typeof core;
type JobRuntime = InstanceType<Core["JobRuntime"]>;
export type ApprovalGate = ReturnType<Core["createApprovalGate"]>;

export interface JobRuntimeDependencies {
  core: Core;
  storage: StorageRuntime;
  emit: (event: ServerEvent) => void;
  getPool: () => SessionPoolLike;
  getRooms: () => RoomHostLike | undefined;
}

export interface JobsRuntime {
  jobsRepo: InstanceType<Core["JobsRepo"]>;
  inboxRepo: InstanceType<Core["InboxRepo"]>;
  approvalsRepo: InstanceType<Core["ApprovalsRepo"]>;
  approvalGate: ApprovalGate;
  askUserGate: AskUserControllerLike;
  secretGate: SecretRequestControllerLike;
  handoverGate: core.BrowserHandoverGate;
  mcpApprovalGate: core.TaskGrantGate;
  jobRuntime: JobRuntime;
  showUnattendedFailure(botId: string, prefix: string, error: unknown): void;
  deliverJobText(job: JobView, text: string): Promise<boolean>;
  setAskRuntime(asks: Pick<core.AskBotRuntime, "annotateReason">): void;
}

/** What a job result or a card answer needs to find its way back: the group, or the bot's own chat. */
export interface JobDeliveryDeps {
  getRooms: () => RoomHostLike | undefined;
  getPool: () => SessionPoolLike;
  showUnattendedFailure: (botId: string, prefix: string, error: unknown) => void;
}

/**
 * Hand a text to the bot where something was started: its group, or — when that group is gone
 * or the bot was removed from it — the bot's own chat, so it never vanishes silently. It is a
 * fresh trigger, so it may reopen a room the relay cap paused. False when it could not be handed
 * over (the owner was told with `failure`).
 */
export async function deliverWhereStarted(
  deps: JobDeliveryDeps,
  target: { botId: string; roomId?: string | undefined; completedJobId?: string },
  text: string,
  failure: string,
  options: { quiet?: boolean } = {},
): Promise<boolean> {
  const rooms = deps.getRooms();
  const { botId, roomId } = target;
  if (roomId !== undefined) {
    const room = rooms?.view(roomId);
    if (rooms !== undefined && room !== undefined && room.memberIds.includes(botId)) {
      try {
        await rooms.followUp(roomId, botId, text, {
          reopen: true,
          ...(target.completedJobId !== undefined ? { completedJobId: target.completedJobId } : {}),
        });
        return true;
      } catch (error) {
        console.error("[pibot] room follow-up could not be delivered", error);
      }
    }
    console.info({ botId, roomId }, "follow-up: no group to return to, sent to the bot's own chat");
  }
  try {
    const runtime: BotRuntimeLike = await deps.getPool().getOrCreate(botId);
    await runtime.session.followUp(text, undefined, undefined, undefined, target.completedJobId);
    return true;
  } catch (error) {
    if (options.quiet !== true) deps.showUnattendedFailure(botId, failure, error);
    else console.error(`[pibot] job redelivery failed (${target.completedJobId ?? botId}):`, error);
    return false;
  }
}

const FAILURE_MERGE_MS = 2_000;
const MAX_LISTED_JOB_TITLES = 5;
const JOB_FAILURE_PREFIX = /^后台任务「([\s\S]+)」的结果没能送达：$/;

interface FailureGroup {
  prefix: string;
  reason: string;
  jobTitles: string[] | undefined;
  count: number;
}

function formatFailureGroup(group: FailureGroup): string {
  if (group.jobTitles !== undefined && group.jobTitles.length > 1) {
    const listed = group.jobTitles.slice(0, MAX_LISTED_JOB_TITLES).map((title) => `「${title}」`).join("、");
    const summary = group.jobTitles.length > MAX_LISTED_JOB_TITLES ? `${listed}等 ${group.jobTitles.length} 个` : listed;
    return `有 ${group.jobTitles.length} 个后台任务的结果没能送达（${summary}）：${group.reason}`;
  }
  const base = `${group.prefix}${group.reason}`;
  return group.count > 1 ? `${base}（共 ${group.count} 条）` : base;
}

/**
 * Coalesce burst unattended failures per bot within a short window so a closed session or shared
 * outage writes one summary notice instead of flooding the chat with one line per job.
 * Different prefixes (e.g. job result vs card wake) and different reasons stay separate.
 */
export function createFailureNotifier(
  getPool: () => SessionPoolLike,
  mergeWindowMs = FAILURE_MERGE_MS,
): (botId: string, prefix: string, error: unknown) => void {
  const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; groups: Map<string, FailureGroup> }>();

  const flush = async (botId: string): Promise<void> => {
    const entry = pending.get(botId);
    if (entry === undefined) return;
    pending.delete(botId);
    try {
      const runtime = await getPool().getOrCreate(botId);
      for (const group of entry.groups.values()) {
        await runtime.session.notice?.(formatFailureGroup(group));
      }
    } catch (noticeError) {
      console.error("[pibot] failure notice could not be shown", noticeError);
    }
  };

  return (botId: string, prefix: string, error: unknown): void => {
    const reason = errorText(error);
    const jobMatch = JOB_FAILURE_PREFIX.exec(prefix);
    const key = jobMatch !== null ? `job\0${reason}` : `prefix\0${prefix}\0${reason}`;
    let entry = pending.get(botId);
    if (entry === undefined) {
      const timer = setTimeout(() => {
        void flush(botId);
      }, mergeWindowMs);
      timer.unref?.();
      entry = { timer, groups: new Map() };
      pending.set(botId, entry);
    }
    const existing = entry.groups.get(key);
    if (existing !== undefined) {
      existing.count += 1;
      if (jobMatch !== null && existing.jobTitles !== undefined) {
        existing.jobTitles.push(jobMatch[1] ?? "");
      }
    } else {
      entry.groups.set(key, {
        prefix,
        reason,
        jobTitles: jobMatch !== null ? [jobMatch[1] ?? ""] : undefined,
        count: 1,
      });
    }
  };
}

/** A finished job's result goes back where the job was started; false when it could not. */
export async function deliverJobText(
  deps: JobDeliveryDeps,
  job: JobView,
  text: string,
  options: { quiet?: boolean } = {},
): Promise<boolean> {
  const target = { ...job, ...(job.status !== "running" ? { completedJobId: job.id } : {}) };
  return await deliverWhereStarted(deps, target, text, `后台任务「${job.title}」的结果没能送达：`, options);
}

export function createJobs(deps: JobRuntimeDependencies): JobsRuntime {
  const { core: runtimeCore, storage } = deps;
  const { db, config, workspaceDir, store, secrets, hosts, ssh } = storage;
  const jobsRepo = new runtimeCore.JobsRepo(db);
  const inboxRepo = new runtimeCore.InboxRepo(db);
  const approvalsRepo = new runtimeCore.ApprovalsRepo(db);
  const asksRef: { current?: Pick<core.AskBotRuntime, "annotateReason"> } = {};
  const emitRef = { emit: deps.emit };
  // A card is raised by a tool, not by the session stream: while a group turn owns the bot,
  // its wait belongs to that room, not to the owner's private window (see room-turn-event.ts).
  const emitFromGate = roomTurnEmitter((event) => emitRef.emit(event));
  const approvalGate = runtimeCore.createApprovalGate({
    repo: approvalsRepo,
    security: () => readSecurity(store),
    dataDir: config.dataDir,
    onEvent: (event) => emitFromGate(event),
    reasonAnnotator: (botId, reason) => asksRef.current?.annotateReason(botId, reason) ?? reason,
    isRunning: (botId) => deps.getPool().get(botId)?.session.isRunning === true,
  });
  approvalGate.recoverAfterRestart();

  const showUnattendedFailure = createFailureNotifier(deps.getPool);
  // ask_user and request_secret cards end the turn; the owner's answer starts the next one where
  // the card was raised. They live in the database, so they survive a restart.
  const cardsRepo = new runtimeCore.CardsRepo(db);
  const wakeForCard: core.CardWake = (target, text) => {
    void deliverWhereStarted({ getRooms: deps.getRooms, getPool: deps.getPool, showUnattendedFailure }, target, text, "卡片的回答没能交给助手：");
  };
  const askUserGate = runtimeCore.createAskUserGate({
    repo: cardsRepo,
    onEvent: (event) => emitFromGate(event),
    wake: wakeForCard,
  });
  const handoverGate = runtimeCore.createBrowserHandoverGate({ onEvent: (event) => emitFromGate(event) });
  const secretGate = runtimeCore.createRequestSecretGate({
    repo: cardsRepo,
    onEvent: (event) => emitFromGate(event),
    wake: wakeForCard,
    onSaveSecret: (keyName, value, site) => {
      secrets.setSecret(keyName, value, site);
    },
  });
  const deliver = (job: JobView, text: string, quiet = false): Promise<boolean> =>
    deliverJobText({ getRooms: deps.getRooms, getPool: deps.getPool, showUnattendedFailure }, job, text, { quiet });
  const jobRuntime = new runtimeCore.JobRuntime({
    repo: jobsRepo,
    dataDir: config.dataDir,
    workspaceDir,
    approvalGate,
    redeliverDelaysMs: [15_000, 60_000, 300_000],
    getMachine: (botId) => {
      const machineId = store.bots.get(botId)?.machine;
      if (machineId === undefined || machineId === null) return undefined;
      const host = hosts.get(machineId);
      return host === undefined ? undefined : { id: host.id, name: host.name, dir: host.dir, ssh };
    },
    findMachine: (key) => {
      const wanted = key.trim().toLowerCase();
      const host = hosts.list().find((item) => item.id.toLowerCase() === wanted || item.name.toLowerCase() === wanted);
      return host === undefined ? undefined : { id: host.id, name: host.name, dir: host.dir, ssh };
    },
    onUpdate: (job) => deps.emit({ type: "job.update", job }),
    onFinished: async (job, context): Promise<boolean> =>
      deliver(job, await jobRuntime.followUpText(job), (context?.attempt ?? 0) > 0),
    onError: (job, error): void => {
      showUnattendedFailure(job.botId, `后台任务「${job.title}」的结果没能送达：`, error);
    },
    onQuiet: async (job, text) => {
      await deliver(job, text);
    },
  });
  jobRuntime.recoverAfterRestart();

  return {
    jobsRepo,
    inboxRepo,
    approvalsRepo,
    approvalGate,
    askUserGate,
    secretGate,
    handoverGate,
    mcpApprovalGate: {
      ensureAlways: (botId, command, reason, signal) => {
        if (approvalGate.ensureAlways === undefined) return approvalGate.ensure(botId, command, reason, signal);
        return approvalGate.ensureAlways(botId, command, reason, signal);
      },
      asksEveryAction: (botId) => approvalGate.asksEveryAction?.(botId) === true,
    },
    jobRuntime,
    showUnattendedFailure,
    deliverJobText: deliver,
    setAskRuntime: (asks) => {
      asksRef.current = asks;
    },
  };
}

