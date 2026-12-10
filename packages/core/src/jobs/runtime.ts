import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { isSilentReply, type JobView } from "@pibot/protocol";
import { addUsage, usageEvent, type JobUsage } from "./agent-usage.js";
import { JOB_LOG_MAX_BYTES, JobLog, readTail } from "./job-log.js";
import { hasPrivateResultReceipt } from "./private-result-receipt.js";
import { scrubSecretEnv } from "../exec/child-env.js";
import { ApprovalGate } from "../exec/gate.js";
import { runInBackgroundRoom } from "../rooms/turn-context.js";
import { redactSecrets, SecretOutputRedactor } from "../remote/output.js";
import {
  REMOTE_JOB_STARTED,
  REMOTE_JOB_REJECTED,
  REMOTE_POLL_MAX_BYTES,
  parseRemotePoll,
  remoteCleanupScript,
  remoteLaunchScript,
  remotePollScript,
  remoteStopScript,
} from "./remote-job.js";
import {
  JobsRepo,
  type Job,
  type JobStatus,
} from "../store/jobs-repo.js";
import {
  formatRoutineJobFollowUp,
  JOB_DONE_DELIVERY_HINT,
  JOB_DONE_PREFIX,
  JOB_QUIET_PREFIX,
  JOB_UNKNOWN_PREFIX,
  jobMetaLine,
} from "../wakeup-format.js";

export interface JobRuntimeOptions {
  repo: JobsRepo;
  dataDir: string;
  workspaceDir: string;
  approvalGate?: ApprovalGate;
  now?: () => number;
  onUpdate?: (job: JobView) => void;
  /**
   * Hand the ended job's result to its bot. Resolving with `false` (or throwing) leaves it owed:
   * the next start (or runtime redelivery, when configured) delivers it again.
   */
  onFinished?: (job: JobView, context?: { attempt: number }) => void | boolean | Promise<void | boolean>;
  /** Called when onFinished throws; the owner should see a system line. */
  onError?: (job: JobView, error: unknown) => void;
  /** Backoff delays for runtime redelivery when a finished delivery fails or returns false. */
  redeliverDelaysMs?: readonly number[];
  /** A running job printed nothing for `quietMs`; `text` is the ready [JOB:quiet] note. */
  onQuiet?: (job: JobView, text: string) => void | Promise<void>;
  /** Silence that counts as "maybe stuck"; tests shrink it. */
  quietMs?: number;
  /** The machine a bot is bound to; its background commands run there unless `host` is given. */
  getMachine?: (botId: string) => JobMachine | undefined;
  /** Any configured machine by id or name (ssh background `host`, and re-attaching after a restart). */
  findMachine?: (hostIdOrName: string) => JobMachine | undefined;
  /** Interval between polls of a remote job; tests shrink it. */
  remotePollMs?: number;
  /** How long a stopped job gets after TERM before KILL; tests shrink it. */
  stopGraceMs?: number;
  /** How long a remote job may stay unreachable before it is given up as unknown; tests shrink it. */
  remoteGiveUpMs?: number;
  /** Size cap of one job log; tests shrink it. */
  logMaxBytes?: number;
}

/** Short SSH calls are all a remote job needs (SshManager satisfies this). */
export interface JobMachine {
  id: string;
  name: string;
  dir: string;
  ssh: {
    exec(id: string, command: string, options?: { timeout?: number }): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number | null }>;
    /** The command with the machine's login PATH in front (SshManager.withLoginPath). */
    withLoginPath?(id: string, command: string): Promise<string>;
  };
}

export interface JobStartOptions {
  roomId?: string;
  /** Run on this configured machine (id or name) instead of the bot's own place. */
  host?: string;
  /** A scheduled routine's child; completion may stay silent. */
  routine?: boolean;
  /** The routine's timer, named in the result note so the bot can pause or edit it. */
  timerId?: string;
}

/** A moved foreground call: the command and its machine show on the job as for a started command. */
export interface TaskStartOptions extends JobStartOptions {
  command?: string;
  machineName?: string;
  handedOff?: boolean;
}

interface RemoteJobState {
  machine: JobMachine;
  log: JobLog;
  /** Raw remote source bytes consumed, independent of redacted local log size. */
  offset: number;
  redactor: SecretOutputRedactor;
  timer?: NodeJS.Timeout;
  /** set while a poll cannot reach the machine */
  outage: boolean;
  /** when the current outage started, so the progress line can say how long it has lasted */
  outageSince: number | undefined;
}

export const REMOTE_POLL_MS = 3_000;
const REMOTE_GONE_NOTE = "\n（远程进程已结束，但没有留下退出码：可能被强制结束，或那台电脑重启过）\n";
/** A machine unreachable this long is given up on: the job becomes unknown and polling stops. */
export const REMOTE_GIVE_UP_MS = 24 * 60 * 60_000;
/** A stopped job gets this long to exit after TERM before it is killed. */
export const JOB_STOP_GRACE_MS = 5_000;
/**
 * After a local command exited, how long its output pipes may stay open. A process it started in
 * the background inherits them and can hold them for ever; the job still ended.
 */
export const JOB_EXIT_DRAIN_MS = 2_000;
/** Running background commands one bot may have at once; a loop of starts is a bug, not work. */
export const MAX_RUNNING_JOBS_PER_BOT = 16;
/** Ended jobs' logs are deleted after this long. */
export const JOB_LOG_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** A result still owed after a restart is delivered only if the job ended this recently. */
export const JOB_REDELIVER_WINDOW_MS = 7 * 24 * 60 * 60_000;
/**
 * A line a background command prints before its answer (e.g. a coding agent's final reply): the
 * result note brings what follows it from the start, instead of the tail of the whole log.
 */
export const JOB_RESULT_MARKER = "[pibot:result]";
/** Log bytes read when building a result note. */
const NOTE_READ_BYTES = 512 * 1024;

interface RunningJob {
  process?: ChildProcess | undefined;
  remoteJob?: RemoteJobState;
  /** A local command's log. */
  log?: JobLog;
  outputRedactors?: SecretOutputRedactor[];
  stopping: boolean;
  /** KILL for a stopped job that ignored TERM. */
  killTimer?: NodeJS.Timeout;
  taskAbort?: () => void;
  /** In-process tasks: where progress lines go while they run (the final text replaces them). */
  taskLog?: string;
  taskRedactor?: SecretOutputRedactor;
  /** Last time the job printed anything (or started). */
  lastOutputAt: number;
  quietTimer: NodeJS.Timeout;
}

/** A job silent this long gets a first look from its bot: it may be waiting for input or hung. */
export const JOB_QUIET_MS = 5 * 60_000;
/**
 * How many times one job may interrupt for silence, and how far apart: the nth look waits
 * another `n * JOB_QUIET_MS`, so 5 / 15 / 30 minutes of silence. A stuck job that nobody
 * noticed nudges rarely instead of every minute, and stops after the cap.
 */
export const JOB_QUIET_MAX_NUDGES = 3;

/** Newest actions kept per job for check_job's diagnosis. */
export const JOB_RECENT_ACTIONS = 5;
/** Ended jobs whose actions stay in memory; the oldest entry is dropped. */
const MAX_JOBS_WITH_ACTIONS = 64;

/** The [JOB:quiet] note for a job that has printed nothing for a while. */
export function quietNote(view: Pick<JobView, "id" | "title">, minutes: number, unreachable?: string): string {
  if (unreachable !== undefined) {
    return [
      `${JOB_QUIET_PREFIX}${view.title}（${view.id}）已经 ${String(minutes)} 分钟连不上 ${unreachable}，拿不到新输出。`,
      `任务在那台电脑上可能还在跑，连上后会接着收结果。用一两句话告诉用户那台电脑连不上；连不上超过 24 小时会按状态未知结束。`,
    ].join("\n");
  }
  return [
    `${JOB_QUIET_PREFIX}${view.title}（${view.id}）已经 ${String(minutes)} 分钟没有新输出，仍在运行。`,
    `最后输出在 ${String(minutes)} 分钟前。先用一两句话（message_user）告诉用户任务久无输出、正在核对，再看是不是卡住了（check_job 看日志）并检查产物是否其实已经写好（进程可能干完活不退出），需要的话提议停掉。`,
  ].join("\n");
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function lineOf(value: unknown): string {
  return typeof value === "string" ? value.trim().split(/\r?\n/, 1)[0] ?? "" : "";
}

/**
 * The newest step of Claude Code in this chunk of its `--output-format stream-json` log, as one
 * short line for the job bar, so the user sees what it does without waking the model. Any other
 * output (and a JSON line split across chunks) yields nothing.
 */
/** Plain shell output has no JSON events: its newest line is the best progress line. */
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;

export function tailStep(chunk: string): string | undefined {
  const lines = chunk.replace(ANSI_ESCAPE, "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? "").trim();
    if (line === "") continue;
    return line.length <= 120 ? line : `…${line.slice(-119)}`;
  }
  return undefined;
}

export function agentStep(chunk: string): string | undefined {
  const lines = chunk.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (!line.startsWith("{") || !line.includes('"assistant"')) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (field(event, "type") !== "assistant") continue;
    const content = field(field(event, "message"), "content");
    if (!Array.isArray(content)) continue;
    for (const block of [...content].reverse()) {
      const step = stepOf(block);
      if (step !== "") return step.length <= 120 ? step : `${step.slice(0, 120)}…`;
    }
  }
  return undefined;
}

/** A stream-json event we cannot read (user/tool result) is not a human-readable action. */
function isEventLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const value: unknown = JSON.parse(trimmed);
    return typeof value === "object" && value !== null && "type" in value;
  } catch {
    return false;
  }
}

/** One action from a log line: a coding agent's event, or a plain line of output. */
export function outputStep(line: string): string | undefined {
  const step = agentStep(line);
  if (step !== undefined) return step;
  return isEventLine(line) ? undefined : tailStep(line);
}

function stepOf(block: unknown): string {
  if (field(block, "type") === "text") return lineOf(field(block, "text"));
  if (field(block, "type") !== "tool_use") return "";
  const name = lineOf(field(block, "name"));
  const input = field(block, "input");
  const file = lineOf(field(input, "file_path")).split("/").pop() ?? "";
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name) && file !== "") return `改 ${file}`;
  if (name === "Read" && file !== "") return `读 ${file}`;
  if (name === "Bash") return `运行 ${lineOf(field(input, "command"))}`;
  if (name === "Grep" || name === "Glob") return `搜索 ${lineOf(field(input, "pattern"))}`;
  return name === "" ? "" : `使用 ${name}`;
}

export interface TaskResult {
  status: Exclude<JobStatus, "running" | "unknown">;
  text: string;
  exitCode?: number | null;
}

export type TaskRunner = (
  signal: AbortSignal,
  report: (text: string) => void,
  jobId?: string,
) => Promise<TaskResult>;

function statusOf(status: JobStatus): JobView["status"] {
  return status;
}

function specRecord(job: Job): Record<string, unknown> | undefined {
  if (typeof job.spec !== "object" || job.spec === null || Array.isArray(job.spec)) return undefined;
  return job.spec as Record<string, unknown>;
}

function specString(job: Job, key: string): string | undefined {
  const value = specRecord(job)?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function specTrue(job: Job, key: string): boolean {
  return specRecord(job)?.[key] === true;
}

function machineNameOf(job: Job): string | undefined {
  return specString(job, "machineName");
}

function roomIdOf(job: Job): string | undefined {
  return specString(job, "roomId");
}

function toView(job: Job, progressText?: string, usage?: JobUsage): JobView {
  const machine = machineNameOf(job);
  const roomId = roomIdOf(job);
  const progress = progressText ?? (job.progress !== null ? String(job.progress) : undefined);
  const command = job.kind === "agent" ? undefined : specString(job, "command");
  return {
    id: job.id,
    botId: job.botId,
    ...(roomId === undefined ? {} : { roomId }),
    kind: job.kind === "agent" ? "agent" : "shell",
    title: job.title,
    ...(machine === undefined ? {} : { machine }),
    status: statusOf(job.status),
    ...(progress === undefined ? {} : { progress }),
    ...(usage === undefined ? {} : { usage }),
    startedAt: job.startedAt ?? Date.now(),
    ...(job.endedAt !== null ? { endedAt: job.endedAt } : {}),
    ...(command === undefined ? {} : { command }),
    ...(specTrue(job, "handedOff") ? { handedOff: true as const } : {}),
  };
}

function tailLines(text: string, tail: number): string {
  const lines = text.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - tail)).join("\n").trimEnd();
}

export class JobRuntime {
  private readonly repo: JobsRepo;
  private readonly dataDir: string;
  private readonly workspaceDir: string;
  private readonly approvalGate: ApprovalGate | undefined;
  private readonly now: () => number;
  private readonly onUpdate: (job: JobView) => void;
  private readonly onFinished: (job: JobView, context?: { attempt: number }) => void | boolean | Promise<void | boolean>;
  private readonly onError: ((job: JobView, error: unknown) => void) | undefined;
  private readonly onQuiet: (job: JobView, text: string) => void | Promise<void>;
  private readonly quietMs: number;
  private readonly getMachine: JobRuntimeOptions["getMachine"];
  private readonly findMachine: JobRuntimeOptions["findMachine"];
  private readonly remotePollMs: number;
  private readonly stopGraceMs: number;
  private readonly remoteGiveUpMs: number;
  private readonly logMaxBytes: number;
  private readonly redeliverDelaysMs: readonly number[];
  /** Results being handed over right now, so a redelivery pass does not send them twice. */
  private readonly delivering = new Set<string>();
  private readonly redeliverTimers = new Map<string, NodeJS.Timeout>();
  private readonly redeliverAttempts = new Map<string, number>();
  private disposed = false;

  /** Filled by recoverAfterRestart: the jobs this boot marked unknown. */
  private markedUnknown: JobView[] = [];
  private readonly running = new Map<string, RunningJob>();
  /** Latest one-line progress of in-process tasks; only meaningful while running. */
  private readonly progressText = new Map<string, string>();
  /** Newest actions (tool steps, progress lines) per job; kept after the end for diagnosis. */
  private readonly recentActions = new Map<string, string[]>();
  /** Tokens each running agent reported; kept after the end so the chip can still show them. */
  private readonly usageTotals = new Map<string, JobUsage>();
  /** Half of a stream-json line that arrived in the next chunk. */
  private readonly lineTail = new Map<string, string>();

  constructor(options: JobRuntimeOptions) {
    this.repo = options.repo;
    this.dataDir = options.dataDir;
    this.workspaceDir = options.workspaceDir;
    this.approvalGate = options.approvalGate;
    this.now = options.now ?? Date.now;
    this.onUpdate = options.onUpdate ?? (() => undefined);
    this.onFinished = options.onFinished ?? (() => undefined);
    this.onError = options.onError;
    this.onQuiet = options.onQuiet ?? (() => undefined);
    this.quietMs = options.quietMs ?? JOB_QUIET_MS;
    this.getMachine = options.getMachine;
    this.findMachine = options.findMachine;
    this.remotePollMs = options.remotePollMs ?? REMOTE_POLL_MS;
    this.stopGraceMs = options.stopGraceMs ?? JOB_STOP_GRACE_MS;
    this.remoteGiveUpMs = options.remoteGiveUpMs ?? REMOTE_GIVE_UP_MS;
    this.logMaxBytes = options.logMaxBytes ?? JOB_LOG_MAX_BYTES;
    this.redeliverDelaysMs = options.redeliverDelaysMs ?? [];
  }

  /**
   * A remote job kept running on its machine while pibot was down: pick it up where the local
   * log ends. Anything else left `running` cannot be known and becomes `unknown`.
   */
  recoverAfterRestart(): number {
    let unknown = 0;
    // Only jobs this restart gave up on get a notice: `unknown` is terminal, so re-announcing
    // every old one on each boot turned a single lost job into a message at every restart.
    this.markedUnknown = [];
    for (const job of this.repo.listRunning()) {
      const machineId = specString(job, "machine");
      const machine = specString(job, "remote") === "detached" && machineId !== undefined ? this.findMachine?.(machineId) : undefined;
      if (machine !== undefined && job.logPath !== null) {
        // Redaction and capping change byte counts; a local size cannot be an SSH cursor.
        // Rebuild from the durable remote log, including any PEM header seen before restart.
        writeFileSync(job.logPath, "");
        this.attachRemote(job.id, job.logPath, machine);
        continue;
      }
      const endNote = specString(job, "remote") === "detached"
        ? "那台电脑已不在设置里，任务可能还在它上面运行"
        : "服务重启时仍在运行";
      this.repo.update(job.id, { status: "unknown", endedAt: this.now(), spec: { ...specRecord(job), endNote } });
      const marked = this.repo.get(job.id);
      if (marked !== undefined) this.markedUnknown.push(toView(marked));
      unknown += 1;
    }
    return unknown;
  }

  /** Jobs the previous process left running, for the startup reconciliation log. */
  listUnknown(): JobView[] {
    return this.markedUnknown;
  }

  private view(job: Job): JobView {
    return toView(job, this.progressText.get(job.id), this.usageTotals.get(job.id));
  }

  activeJobs(botId: string): number {
    let count = 0;
    for (const [id, running] of this.running) {
      // Remote jobs and agent tasks have no local process; they count until they leave `running`.
      if (running.process?.killed !== true && this.repo.get(id)?.botId === botId) count += 1;
    }
    return count;
  }

  list(botId: string): JobView[] {
    // The API promises that a long-running job is never hidden by a burst of newer history.
    const jobs = this.repo.listByBot(botId).map((job) => this.view(job));
    return jobs.filter((job, index) => index < 50 || job.status === "running");
  }

  get(id: string): JobView | undefined {
    const job = this.repo.get(id);
    return job === undefined ? undefined : this.view(job);
  }

  async log(id: string, tail = 200): Promise<string> {
    const job = this.repo.get(id);
    if (job === undefined || job.logPath === null) return "";
    const safeTail = Number.isFinite(tail) ? Math.max(1, Math.min(10_000, Math.trunc(tail))) : 200;
    // Never the whole file: a runaway job's log can be far bigger than memory.
    return tailLines(await readTail(job.logPath, Math.min(2 * 1024 * 1024, safeTail * 1024)), safeTail);
  }

  /** A running job's timing and log size, for check_job; undefined once it is not running here. */
  liveStats(id: string): { startedAt: number; lastOutputAt: number; logBytes: number } | undefined {
    const state = this.running.get(id);
    const job = this.repo.get(id);
    if (state === undefined || job === undefined) return undefined;
    let logBytes = 0;
    try {
      if (job.logPath !== null) logBytes = statSync(job.logPath).size;
    } catch {
      // No log yet.
    }
    return { startedAt: job.startedAt ?? state.lastOutputAt, lastOutputAt: state.lastOutputAt, logBytes };
  }

  /** The newest actions recorded for a job, oldest first (kept after it ends). */
  recentSteps(id: string): string[] {
    return [...(this.recentActions.get(id) ?? [])];
  }

  /** The job's full log on disk; check_job points the model at it instead of pasting it. */
  logPath(id: string): string | undefined {
    return this.repo.get(id)?.logPath ?? undefined;
  }

  /** True while an approval card for this bot is open; a job's helper may be blocked on it. */
  awaitingApproval(botId: string): boolean {
    return this.approvalGate?.isWaiting(botId) ?? false;
  }

  /** Keep one action, dropping the oldest; adjacent repeats are noise. */
  private recordStep(id: string, step: string): void {
    const existing = this.recentActions.get(id);
    if (existing !== undefined && existing[existing.length - 1] === step) return;
    if (existing === undefined && this.recentActions.size >= MAX_JOBS_WITH_ACTIONS) {
      const oldest = this.recentActions.keys().next().value;
      if (oldest !== undefined) this.recentActions.delete(oldest);
    }
    // Re-insert so the map stays in least-recently-used order.
    this.recentActions.delete(id);
    const list = existing ?? [];
    list.push(step);
    if (list.length > JOB_RECENT_ACTIONS) list.splice(0, list.length - JOB_RECENT_ACTIONS);
    this.recentActions.set(id, list);
  }

  /** Build the compact job-lane message consumed by the bot after completion. */
  async followUpText(view: JobView): Promise<string> {
    const job = this.repo.get(view.id);
    const logPath = job?.logPath ?? undefined;
    const timerId = job === undefined ? undefined : specString(job, "timerId");
    const meta = jobMetaLine({ id: view.id, machine: view.machine, logPath, timerId });
    if (view.status === "unknown") return this.unknownText(view, job, meta);
    const status = view.status === "succeeded"
      ? "成功"
      : view.status === "failed"
        ? "失败"
        : view.status === "cancelled"
          ? ["已取消", job === undefined ? undefined : specString(job, "stopReason")].filter((part) => part !== undefined).join("，")
          : "未知";
    const exitCode = job?.exitCode;
    const suffix = exitCode === null || exitCode === undefined ? "" : `，退出码 ${exitCode}`;
    const elapsed = Math.max(0, (view.endedAt ?? this.now()) - view.startedAt);
    const minutes = Math.max(1, Math.round(elapsed / 60_000));
    const body = await this.resultBody(view, logPath);
    if (job !== undefined && specTrue(job, "routine")) {
      return formatRoutineJobFollowUp({ title: view.title, status: view.status, log: body, meta });
    }
    const header = `${JOB_DONE_PREFIX}${view.title} 结束（${status}${suffix}，用时 ${String(minutes)} 分钟）`;
    return [header, meta, body, JOB_DONE_DELIVERY_HINT].filter((part) => part !== "").join("\n");
  }

  /**
   * What the bot reads of an ended job. A helper's log is its answer (from the start). A command
   * that printed JOB_RESULT_MARKER gets what follows the last marker, also from the start;
   * anything else gets the tail, where the error and the final status are.
   */
  private async resultBody(view: JobView, logPath: string | undefined): Promise<string> {
    if (logPath === undefined) return "";
    const text = (await readTail(logPath, NOTE_READ_BYTES)).trimEnd();
    if (text === "") return "";
    const fromStart = (value: string): string =>
      value.length <= 4000 ? value : `${value.slice(0, 4000)}…（已截断，全文见日志）`;
    const lines = text.split(/\r?\n/);
    const marker = lines.findLastIndex((line) => line.trim() === JOB_RESULT_MARKER);
    if (marker >= 0) {
      const result = lines.slice(marker + 1).join("\n").trim();
      if (result !== "" || view.kind === "agent") return fromStart(result);
    }
    if (view.kind === "agent") return fromStart(text.trim());
    const log = tailLines(text, 20);
    return log.length <= 1500 ? log : `…（前面已省略，全文见日志）${log.slice(log.length - 1500)}`;
  }

  /** A job nobody saw end: what is known, the newest output, and what to check before redoing it. */
  private async unknownText(view: JobView, job: Job | undefined, meta: string): Promise<string> {
    const endNote = (job === undefined ? undefined : specString(job, "endNote")) ?? "服务重启时仍在运行";
    const header = `${JOB_UNKNOWN_PREFIX}${view.title} 状态未知（${endNote}）`;
    let advice: string;
    if (job !== undefined && specTrue(job, "routine")) {
      advice = "这一轮定时任务没跑完，下次到点会再跑。";
    } else if (view.kind === "agent") {
      advice = `子任务被中断了。它的对话还在：要接着做，用 run_subagent 的 resume 填 ${view.id}。`;
    } else if (view.machine !== undefined) {
      advice = "没看到它结束。先看日志末尾确认做到了哪一步，再决定要不要重跑；部署、推送、发消息这类有副作用的命令不要直接重跑。";
    } else {
      advice = "进程多半已随服务重启结束。先看日志末尾确认做到了哪一步，再决定要不要重跑；部署、推送、发消息这类有副作用的命令不要直接重跑。";
    }
    const tail = job?.logPath === null || job === undefined || view.kind === "agent"
      ? ""
      : tailLines(await readTail(job.logPath, 64 * 1024), 10);
    const clipped = tail.length <= 1200 ? tail : `…${tail.slice(tail.length - 1200)}`;
    return [header, meta, advice, clipped === "" ? "" : `日志末尾：\n${clipped}`].filter((part) => part !== "").join("\n");
  }

  /** Persist a launch intent before SSH: losing its acknowledgement must never invite a rerun. */
  private async startRemote(input: {
    id: string;
    botId: string;
    label: string;
    command: string;
    logPath: string;
    machine: JobMachine;
    room: { roomId?: string };
  }): Promise<JobView> {
    const { id, machine } = input;
    // Preflight local storage before the first remote side effect.
    await writeFile(input.logPath, "");
    const job = this.repo.create({
      id,
      botId: input.botId,
      kind: "shell",
      title: input.label,
      spec: {
        command: input.command,
        machine: machine.id,
        machineName: machine.name,
        remote: "detached",
        launchPending: true,
        ...input.room,
      },
      logPath: input.logPath,
      startedAt: this.now(),
      status: "running",
    });
    this.attachRemote(id, input.logPath, machine);
    this.onUpdate(this.view(job));
    let launched: Awaited<ReturnType<JobMachine["ssh"]["exec"]>>;
    try {
      const command = (await machine.ssh.withLoginPath?.(machine.id, input.command)) ?? input.command;
      launched = await machine.ssh.exec(machine.id, remoteLaunchScript(id, machine.dir, command), { timeout: 30 });
    } catch {
      // SSH cannot tell us whether the command ran. Keep the same id and poll it, including
      // after restart; never run the launch script again as part of recovery.
      this.killIfStoppedDuringLaunch(id, machine);
      return this.view(this.repo.get(id) ?? job);
    }
    if (launched.exitCode !== 0 && launched.stderr.toString("utf8").includes(REMOTE_JOB_REJECTED)) {
      const reason = launched.stderr.toString("utf8").trim().split(/\r?\n/).find((line) => line.trim() !== "");
      await this.end(id, "failed", launched.exitCode, reason ?? `工作目录 ${machine.dir} 不可用`);
      throw new Error(`没能在 ${machine.name} 上启动：${reason ?? `工作目录 ${machine.dir} 不可用`}`);
    }
    if (launched.stdout.toString("utf8").includes(REMOTE_JOB_STARTED)) {
      const current = this.repo.get(id);
      if (current !== undefined) this.repo.update(id, { spec: { ...specRecord(current), launchPending: false } });
      this.progressText.delete(id);
    }
    this.killIfStoppedDuringLaunch(id, machine);
    const view = this.view(this.repo.get(id) ?? job);
    this.onUpdate(view);
    return view;
  }

  /**
   * A stop that came while the launch was in flight signalled a runner that did not exist yet,
   * and the poll may already have ended the job; end whatever the launch put on the machine.
   */
  private killIfStoppedDuringLaunch(id: string, machine: JobMachine): void {
    const ended = this.repo.get(id)?.status === "cancelled";
    if (!ended && this.running.get(id)?.stopping !== true) return;
    const script = ended ? `(${remoteStopScript(id, "KILL")})\n${remoteCleanupScript(id)}` : remoteStopScript(id, "KILL");
    void machine.ssh.exec(machine.id, script, { timeout: 15 }).catch(() => undefined);
  }

  private attachRemote(id: string, logPath: string, machine: JobMachine): void {
    const log = new JobLog(logPath, this.logMaxBytes);
    const state: RemoteJobState = { machine, log, offset: 0, redactor: new SecretOutputRedactor(), outage: false, outageSince: undefined };
    this.running.set(id, { stopping: false, remoteJob: state, ...this.quietWatch(id) });
    const job = this.repo.get(id);
    if (job !== undefined && specTrue(job, "launchPending")) {
      this.progressText.set(id, "启动结果待确认，先不要重跑；正在核对远程状态");
    }
    const tick = async (): Promise<void> => {
      let finished: boolean;
      try {
        finished = await this.pollRemote(id, state);
      } catch {
        // Nothing in a poll may end polling by accident; the next one tries again.
        finished = false;
      }
      if (finished || !this.running.has(id)) return;
      state.timer = setTimeout(() => void tick(), this.remotePollMs);
      state.timer.unref();
    };
    state.timer = setTimeout(() => void tick(), this.remotePollMs);
    state.timer.unref();
  }

  /** One poll: copy new remote bytes, then finish when the exit file is there. True = finished. */
  private async pollRemote(id: string, state: RemoteJobState): Promise<boolean> {
    let result: { stdout: Buffer; exitCode: number | null } | undefined;
    try {
      result = await state.machine.ssh.exec(state.machine.id, remotePollScript(id, state.offset), { timeout: 20 });
    } catch {
      result = undefined;
    }
    const poll = result?.exitCode === 0 ? parseRemotePoll(result.stdout) : undefined;
    const job = this.repo.get(id);
    const launchPending = job !== undefined && specTrue(job, "launchPending");
    // A stop the owner asked for outranks an uncertain launch: they want the job gone, and a
    // missing runner is then the answer. Otherwise the SSH call may still reach the machine
    // after our timeout, and a missing runner is not proof of failure while its launch is
    // uncertain; keep reconciling without relaunching.
    const stopping = this.running.get(id)?.stopping === true;
    if (poll === undefined || (launchPending && !stopping && !poll.alive && poll.exitCode === undefined)) {
      this.setOutage(id, state, true);
      if (state.outageSince !== undefined && this.now() - state.outageSince >= this.remoteGiveUpMs) {
        const hours = Math.max(1, Math.round(this.remoteGiveUpMs / 3_600_000));
        await this.end(id, "unknown", null, `连不上 ${state.machine.name} 超过 ${String(hours)} 小时，任务可能还在它上面运行`);
        return true;
      }
      return false;
    }
    if (launchPending && job !== undefined) this.repo.update(id, { spec: { ...specRecord(job), launchPending: false } });
    this.setOutage(id, state, false);
    if (launchPending) this.progressText.delete(id);
    if (poll.data.length > 0) {
      state.offset += poll.data.length;
      this.touch(id);
      const safe = Buffer.from(state.redactor.write(poll.data));
      state.log.write(safe);
      if (safe.length > 0) this.noteOutput(id, safe);
    }
    // More backlog than one poll carries: finish only after the rest is copied.
    if (poll.data.length >= REMOTE_POLL_MAX_BYTES) return false;
    if (poll.exitCode !== undefined) {
      await this.end(id, stopping ? "cancelled" : poll.exitCode === 0 ? "succeeded" : "failed", poll.exitCode);
    } else if (!poll.alive) {
      if (!stopping) state.log.write(Buffer.from(REMOTE_GONE_NOTE));
      await this.end(id, stopping ? "cancelled" : "failed", null);
    } else {
      return false;
    }
    void state.machine.ssh.exec(state.machine.id, remoteCleanupScript(id), { timeout: 15 }).catch(() => undefined);
    return true;
  }

  /** Shown as the job's progress line while the machine cannot be reached; the job keeps running. */
  private setOutage(id: string, state: RemoteJobState, down: boolean): void {
    if (down) {
      state.outageSince ??= this.now();
      const minutes = Math.max(1, Math.round((this.now() - state.outageSince) / 60_000));
      const job = this.repo.get(id);
      const text = job !== undefined && specTrue(job, "launchPending")
        ? `启动结果待确认，先不要重跑；已核对 ${String(minutes)} 分钟`
        : `连不上 ${state.machine.name}，已重试 ${String(minutes)} 分钟`;
      if (state.outage && this.progressText.get(id) === text) return;
      state.outage = true;
      this.progressText.set(id, text);
    } else {
      if (!state.outage) return;
      state.outage = false;
      state.outageSince = undefined;
      this.progressText.delete(id);
    }
    const job = this.repo.get(id);
    if (job !== undefined) this.onUpdate(this.view(job));
  }

  private assertShellCapacity(botId: string): void {
    if (this.activeJobs(botId) >= MAX_RUNNING_JOBS_PER_BOT) {
      throw new Error(`已有 ${String(MAX_RUNNING_JOBS_PER_BOT)} 个后台任务在跑，先等它们结束或停掉不需要的（check_job 列出、stop_job 停止）。`);
    }
  }

  async start(botId: string, command: string, title: string, options: JobStartOptions = {}): Promise<JobView> {
    const { roomId } = options;
    const trimmed = command.trim();
    const label = title.trim() || trimmed.slice(0, 100) || "后台任务";
    if (trimmed === "") throw new Error("命令不能为空");
    const wanted = options.host?.trim();
    const machine = wanted === undefined || wanted === "" ? this.getMachine?.(botId) : this.findMachine?.(wanted);
    if (wanted !== undefined && wanted !== "" && machine === undefined) throw new Error(`没有这台电脑：${wanted}`);
    this.assertShellCapacity(botId);
    await this.approvalGate?.ensure(
      botId,
      trimmed,
      machine === undefined ? undefined : `在 ${machine.name} 上运行`,
    );
    const jobsDir = join(this.dataDir, "jobs");
    await mkdir(jobsDir, { recursive: true });
    const id = randomUUID();
    const logPath = join(jobsDir, `${id}.log`);
    const room = roomId === undefined || roomId === "" ? {} : { roomId };
    if (machine !== undefined) {
      return this.startRemote({ id, botId, label, command: trimmed, logPath, machine, room });
    }
    const startedAt = this.now();
    const job = this.repo.create({
      id,
      botId,
      kind: "shell",
      title: label,
      spec: { command: trimmed, ...room },
      logPath,
      startedAt,
      status: "running",
    });
    const log = new JobLog(logPath, this.logMaxBytes);
    let child: ChildProcess;
    try {
      child = spawn(trimmed, {
        cwd: this.workspaceDir,
        env: scrubSecretEnv(),
        shell: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      await this.end(id, "failed", 1, undefined, log);
      throw error;
    }
    const stdoutRedactor = new SecretOutputRedactor();
    const stderrRedactor = new SecretOutputRedactor();
    child.stdout?.on("data", (chunk: Buffer) => {
      this.touch(id);
      const safe = Buffer.from(stdoutRedactor.write(chunk));
      log.write(safe);
      if (safe.length > 0) this.noteOutput(id, safe);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      log.write(Buffer.from(stderrRedactor.write(chunk)));
      this.touch(id);
    });
    this.running.set(id, { process: child, log, outputRedactors: [stdoutRedactor, stderrRedactor], stopping: false, ...this.quietWatch(id) });
    this.onUpdate(this.view(job));
    const settle = (exitCode: number): void => {
      const stopped = this.running.get(id)?.stopping === true;
      void this.end(id, stopped ? "cancelled" : exitCode === 0 ? "succeeded" : "failed", exitCode);
    };
    let drainTimer: NodeJS.Timeout | undefined;
    child.once("error", () => {
      clearTimeout(drainTimer);
      void this.end(id, "failed", 1);
    });
    // `close` waits for every holder of the output pipes. A process the command left running in
    // the background holds them for as long as it lives, so the end of the command itself is
    // `exit`; the pipes get a moment to drain, and are read (and dropped) after that so the
    // leftover process is not killed by a broken pipe.
    child.once("exit", (code, signal) => {
      const exitCode = code ?? (signal === null ? 1 : 128);
      drainTimer = setTimeout(() => {
        if (!this.running.has(id)) return;
        log.write(Buffer.from("\n（命令已退出；它在后台留下的进程还开着输出，BadBot 不再跟踪它）\n"));
        settle(exitCode);
      }, JOB_EXIT_DRAIN_MS);
      drainTimer.unref();
    });
    child.once("close", (code, signal) => {
      clearTimeout(drainTimer);
      settle(code ?? (signal === null ? 1 : 128));
    });
    return this.view(job);
  }

  /**
   * Start an in-process asynchronous task. Its progress lines go to the job log while it runs,
   * so check_job works as for a shell job; when it ends its final text follows a
   * JOB_RESULT_MARKER, so the [JOB] note leads with the conclusion and the steps stay readable.
   */
  async startTask(
    botId: string,
    kind: "shell" | "agent",
    title: string,
    run: TaskRunner,
    options: TaskStartOptions = {},
  ): Promise<JobView> {
    if (kind === "shell") this.assertShellCapacity(botId);
    const label = title.trim().slice(0, 100) || "后台任务";
    const jobsDir = join(this.dataDir, "jobs");
    await mkdir(jobsDir, { recursive: true });
    const id = randomUUID();
    const logPath = join(jobsDir, `${id}.log`);
    const startedAt = this.now();
    const room = options.roomId === undefined || options.roomId === "" ? {} : { roomId: options.roomId };
    const spec: Record<string, unknown> = { kind, ...room };
    if (options.routine === true) spec.routine = true;
    if (options.timerId !== undefined) spec.timerId = options.timerId;
    if (options.command !== undefined) spec.command = options.command;
    if (options.machineName !== undefined) spec.machineName = options.machineName;
    if (options.handedOff === true) spec.handedOff = true;
    // Log setup can fail (disk full, directory removed). Do it before claiming a running job.
    await writeFile(logPath, "");
    const job = this.repo.create({
      id,
      botId,
      kind,
      title: label,
      spec,
      logPath,
      startedAt,
      status: "running",
    });
    const controller = new AbortController();
    this.running.set(id, {
      process: undefined,
      stopping: false,
      taskAbort: () => controller.abort(),
      taskLog: logPath,
      taskRedactor: new SecretOutputRedactor(),
      ...this.quietWatch(id),
    });
    this.onUpdate(this.view(job));
    void (async () => {
      let result: TaskResult;
      try {
        // The task belongs to the conversation it was started from: what it asks the owner to
        // confirm is that conversation's card, even when the turn that started it is long over.
        result = await runInBackgroundRoom(options.roomId, () =>
          run(controller.signal, (text) => this.reportProgress(id, text), id),
        );
      } catch (error) {
        result = {
          status: "failed",
          text: error instanceof Error ? error.message : String(error),
        };
      }
      const state = this.running.get(id);
      // The stop grace period already delivered this job's cancellation. A late runner no
      // longer owns its log (which may even have been pruned), so discard its result too.
      if (state === undefined) return;
      const stopped = state?.stopping === true || controller.signal.aborted;
      const status = stopped ? "cancelled" : result.status;
      const safe = redactSecrets(result.text);
      const text = safe.length <= 8000 ? safe : `${safe.slice(0, 8000)}…（已截断）`;
      try {
        // Progress lines end with a newline, so the marker starts its own line.
        appendFileSync(logPath, `${JOB_RESULT_MARKER}\n${text}`, "utf8");
      } catch {
        // The status is still useful even if the log cannot be written.
      }
      this.finish(id, status, stopped ? null : (result.exitCode ?? null));
    })();
    return this.view(job);
  }

  /**
   * Progress of a running in-process task: its first line is the job's progress line, the
   * whole text is appended to the job log (what check_job shows).
   * Ignored once the task ended.
   */
  reportProgress(id: string, text: string): void {
    const state = this.running.get(id);
    const trimmed = (state?.taskRedactor?.write(Buffer.from(`${text}\n`)) ?? redactSecrets(text)).trim();
    if (trimmed === "" || state === undefined) return;
    state.lastOutputAt = this.now();
    const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? trimmed;
    const line = firstLine.length <= 120 ? firstLine : `${firstLine.slice(0, 120)}…`;
    this.progressText.set(id, line);
    this.recordStep(id, line);
    if (state.taskLog !== undefined) {
      try {
        appendFileSync(state.taskLog, `${trimmed}\n`);
      } catch {
        // A progress line that cannot be logged is still shown as the progress line.
      }
    }
    const job = this.repo.get(id);
    if (job !== undefined) this.onUpdate(this.view(job));
  }

  /**
   * Look in on a job that has gone quiet, waiting longer after each look (5, 15, 30 minutes of
   * silence at the default beat). A stuck job nobody noticed asks once in a while instead of
   * every minute, and `JOB_QUIET_MAX_NUDGES` caps the total. Fresh output clears the debt, so the
   * next stretch of silence starts over at the first look.
   */
  private quietWatch(id: string): { lastOutputAt: number; quietTimer: NodeJS.Timeout } {
    let nudges = 0;
    const arm = (delayMs: number): NodeJS.Timeout => {
      const timer = setTimeout(() => {
        const state = this.running.get(id);
        if (state === undefined) return;
        const silent = this.now() - state.lastOutputAt;
        // Talking again clears the debt: the next silence is a new problem.
        if (silent < this.quietMs) {
          nudges = 0;
          state.quietTimer = arm(this.quietMs - silent);
          return;
        }
        // Past the cap it stops asking but keeps watching, so output that resumes clears the debt.
        if (nudges >= JOB_QUIET_MAX_NUDGES) {
          state.quietTimer = arm(this.quietMs);
          return;
        }
        nudges += 1;
        const job = this.repo.get(id);
        if (job?.status !== "running") return;
        const minutes = Math.max(1, Math.round(silent / 60_000));
        const outage = state.remoteJob?.outage === true ? state.remoteJob.machine.name : undefined;
        void Promise.resolve(this.onQuiet(this.view(job), quietNote(job, minutes, outage))).catch(() => undefined);
        state.quietTimer = arm(this.quietMs * (nudges + 1));
      }, delayMs);
      timer.unref();
      return timer;
    };
    return { lastOutputAt: this.now(), quietTimer: arm(this.quietMs) };
  }

  private touch(id: string): void {
    const state = this.running.get(id);
    if (state !== undefined) state.lastOutputAt = this.now();
  }

  /**
   * Coding agents print one JSON event per line, and a line can straddle two chunks. Hold the
   * unfinished tail until its newline lands, then fold every complete line into the total.
   */
  private noteUsage(id: string, lines: readonly string[]): void {
    let total = this.usageTotals.get(id);
    let changed = false;
    for (const line of lines) {
      const event = usageEvent(line);
      if (event === undefined) continue;
      total = addUsage(total, event);
      changed = true;
    }
    if (changed && total !== undefined) this.usageTotals.set(id, total);
  }

  /** Complete lines of this chunk; a partial line waits in `lineTail` for the next chunk. */
  private completeLines(id: string, text: string): string[] {
    const buffer = (this.lineTail.get(id) ?? "") + text;
    const lines = buffer.split("\n");
    const rest = lines.pop() ?? "";
    this.lineTail.set(id, rest.length > 65_536 ? "" : rest);
    return lines;
  }

  private noteOutput(id: string, chunk: Buffer): void {
    // Output after the end (a process the command left behind) belongs to no job.
    if (!this.running.has(id)) return;
    this.touch(id);
    const text = chunk.toString("utf8");
    const lines = this.completeLines(id, text);
    this.noteUsage(id, lines);
    // One action per complete line: a coding agent's event, or one line of shell output.
    const steps: string[] = [];
    for (const line of lines) {
      const step = outputStep(line);
      if (step !== undefined) steps.push(step);
    }
    // A chunk without any newline (e.g. \r progress) is the best action we have right now.
    if (lines.length === 0) {
      const step = outputStep(text);
      if (step !== undefined) steps.push(step);
    }
    for (const step of steps) this.recordStep(id, step);
    const latest = steps[steps.length - 1];
    if (latest === undefined || latest === this.progressText.get(id)) return;
    this.progressText.set(id, latest);
    const job = this.repo.get(id);
    if (job !== undefined) this.onUpdate(this.view(job));
  }

  /** `reason` reaches the bot with the cancelled result, so it knows not to start the job again. */
  stop(id: string, reason?: string): boolean {
    const state = this.running.get(id);
    if (state === undefined) return false;
    const job = reason === undefined ? undefined : this.repo.get(id);
    if (job !== undefined) this.repo.update(id, { spec: { ...specRecord(job), stopReason: reason } });
    if (state.stopping) return true;
    state.stopping = true;
    if (state.taskAbort !== undefined) {
      state.taskAbort();
      // A task that does not wrap up after its abort is ended here; its late result is dropped.
      state.killTimer = setTimeout(() => void this.end(id, "cancelled", null), this.stopGraceMs * 6);
      state.killTimer.unref();
      return true;
    }
    const remote = state.remoteJob;
    if (remote !== undefined) {
      // The next poll sees the runner gone and ends the job as cancelled. An unreachable
      // machine cannot be told, so the job ends here and the machine keeps whatever ran.
      const signal = (name: "TERM" | "KILL"): void => {
        void remote.machine.ssh.exec(remote.machine.id, remoteStopScript(id, name), { timeout: 15 }).then(
          (result) => {
            if (result.exitCode === 255) void this.end(id, "cancelled", null);
          },
          () => void this.end(id, "cancelled", null),
        );
      };
      signal("TERM");
      state.killTimer = setTimeout(() => {
        if (this.running.has(id)) signal("KILL");
      }, this.stopGraceMs);
      state.killTimer.unref();
      return true;
    }
    const childProcess = state.process;
    if (childProcess === undefined) return false;
    const signal = (name: NodeJS.Signals): void => {
      const pid = childProcess.pid;
      if (pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-pid, name);
          return;
        } catch {
          // The group is gone or was never made; signal the shell itself.
        }
      }
      childProcess.kill(name);
    };
    signal("SIGTERM");
    // A command that ignores TERM would keep the job running for ever.
    state.killTimer = setTimeout(() => {
      if (this.running.has(id)) signal("SIGKILL");
    }, this.stopGraceMs);
    state.killTimer.unref();
    return true;
  }

  /** End a job after its log is flushed, so the result note reads the whole of it. */
  private async end(id: string, status: JobStatus, exitCode: number | null, endNote?: string, log?: JobLog): Promise<void> {
    const state = this.running.get(id);
    for (const redactor of state?.outputRedactors ?? []) state?.log?.write(Buffer.from(redactor.end()));
    if (state?.remoteJob !== undefined) state.remoteJob.log.write(Buffer.from(state.remoteJob.redactor.end()));
    await (log ?? state?.log ?? state?.remoteJob?.log)?.close();
    if (endNote !== undefined) {
      const job = this.repo.get(id);
      if (job?.status === "running") this.repo.update(id, { spec: { ...specRecord(job), endNote } });
    }
    this.finish(id, status, exitCode);
  }

  private finish(id: string, status: JobStatus, exitCode: number | null): void {
    const previous = this.repo.get(id);
    if (previous === undefined || previous.status !== "running") return;
    const state = this.running.get(id);
    clearTimeout(state?.quietTimer);
    clearTimeout(state?.remoteJob?.timer);
    clearTimeout(state?.killTimer);
    // Normally flushed already (end); this only covers a path that finished without it.
    void (state?.log ?? state?.remoteJob?.log)?.close();
    this.running.delete(id);
    this.progressText.delete(id);
    this.lineTail.delete(id);
    this.repo.update(id, { status, exitCode, endedAt: this.now() });
    const next = this.repo.get(id);
    if (next === undefined) return;
    const view = toView(next);
    this.onUpdate(view);
    void this.safeFinished(view);
  }

  /**
   * Hand an ended job's result to its bot, and record that it arrived. Until then the job counts
   * as owed. On restart a private transcript receipt proves consumption even if the callback or
   * SQLite write never finished. A routine with nothing to say (NO_REPLY) wakes nobody.
   */
  private scheduleRedelivery(id: string, attempt: number): void {
    if (this.disposed || attempt >= this.redeliverDelaysMs.length) return;
    const delayMs = this.redeliverDelaysMs[attempt];
    if (delayMs === undefined) return;
    this.redeliverAttempts.set(id, attempt + 1);
    const timer = setTimeout(() => {
      this.redeliverTimers.delete(id);
      if (this.disposed) return;
      const latest = this.repo.get(id);
      if (latest === undefined || latest.deliveredAt !== null) {
        this.redeliverAttempts.delete(id);
        return;
      }
      void this.safeFinished(toView(latest));
    }, delayMs);
    timer.unref();
    this.redeliverTimers.set(id, timer);
  }

  private async safeFinished(view: JobView): Promise<void> {
    if (this.delivering.has(view.id)) return;
    const existingTimer = this.redeliverTimers.get(view.id);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.redeliverTimers.delete(view.id);
    }
    const attempt = this.redeliverAttempts.get(view.id) ?? 0;
    this.delivering.add(view.id);
    let delivered: void | boolean = true;
    try {
      if (!hasPrivateResultReceipt(this.dataDir, view.botId, view.id) && !(await this.silentRoutine(view))) {
        delivered = await this.onFinished(view, { attempt });
      }
      if (delivered !== false) {
        this.redeliverAttempts.delete(view.id);
        this.repo.update(view.id, { deliveredAt: this.now() });
      }
    } catch (error: unknown) {
      delivered = false;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[pibot] job onFinished failed (${view.id}): ${message}`);
      if (attempt === 0) {
        try {
          this.onError?.(view, error);
        } catch {
          // A failing error handler must not throw out of finish.
        }
      }
    } finally {
      this.delivering.delete(view.id);
    }
    if (delivered === false) this.scheduleRedelivery(view.id, attempt);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.redeliverTimers.values()) clearTimeout(timer);
    this.redeliverTimers.clear();
  }

  private async silentRoutine(view: JobView): Promise<boolean> {
    const job = this.repo.get(view.id);
    if (job === undefined || !specTrue(job, "routine") || view.status !== "succeeded") return false;
    return isSilentReply(await this.resultBody(view, job.logPath ?? undefined));
  }

  /**
   * Deliver the results a previous process ended (or marked unknown) but never handed over.
   * Call once at startup, after the bots' sessions can take follow-ups; oldest first per bot,
   * bots side by side so one waiting on its owner does not hold up the rest.
   */
  async redeliverPending(): Promise<number> {
    const owed = this.repo.listUndelivered(this.now() - JOB_REDELIVER_WINDOW_MS);
    const byBot = new Map<string, typeof owed>();
    for (const job of owed) byBot.set(job.botId, [...(byBot.get(job.botId) ?? []), job]);
    await Promise.all([...byBot.values()].map(async (jobs) => {
      for (const job of jobs) await this.safeFinished(toView(job));
    }));
    return owed.length;
  }

  /** Delete the logs of jobs that ended more than JOB_LOG_RETENTION_MS ago. */
  async pruneLogs(): Promise<number> {
    let removed = 0;
    for (const job of this.repo.listLogsEndedBefore(this.now() - JOB_LOG_RETENTION_MS)) {
      if (job.logPath === null) continue;
      try {
        await unlink(job.logPath);
      } catch {
        // Already gone.
      }
      this.repo.update(job.id, { logPath: null });
      removed += 1;
    }
    return removed;
  }
}
