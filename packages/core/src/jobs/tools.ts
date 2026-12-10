import { defineTool, type AgentToolResult, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { bufferedPipeEnd, type JobView } from "@pibot/protocol";
import { Type } from "typebox";
import { spillOutput } from "../exec/output-cut.js";
import { cardRoomFor } from "../rooms/turn-context.js";
import { textToolResult } from "../tools/result.js";
import { JOB_QUIET_MS, JOB_RECENT_ACTIONS, outputStep, type JobRuntime, type TaskResult, type TaskRunner } from "./runtime.js";

/** Lines read for the fallback action list; they are never shown as a raw log by default. */
const CHECK_JOB_LOG_LINES = 20;
/** An explicit `tail` still goes through the same size cap. */
export const CHECK_JOB_MAX_CHARS = 4_000;
const COMMAND_MAX_CHARS = 200;
const CLIPPED_PREFIX = "…(前面已省略)\n";

/** Logs end with the interesting part (the error, the final status), so keep the tail. */
function keepTail(text: string): string {
  if (text.length <= CHECK_JOB_MAX_CHARS) return text;
  return `${CLIPPED_PREFIX}${text.slice(text.length - (CHECK_JOB_MAX_CHARS - CLIPPED_PREFIX.length))}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** One status word plus how long the job has been going. */
function statusLine(job: JobView, stats: { lastOutputAt: number } | undefined, waiting: boolean, now: number): string {
  const elapsed = duration((job.endedAt ?? now) - job.startedAt);
  if (job.status !== "running") return `${endedLabel(job.status)} · 用时 ${elapsed}`;
  if (waiting) return `等确认 · 已跑 ${elapsed}`;
  if (stats !== undefined && now - stats.lastOutputAt >= JOB_QUIET_MS) {
    return `卡住 · 已跑 ${elapsed} · 最后输出 ${ago(now - stats.lastOutputAt)}`;
  }
  return stats === undefined
    ? `运行中 · 已跑 ${elapsed}`
    : `运行中 · 已跑 ${elapsed} · 最后输出 ${ago(now - stats.lastOutputAt)}`;
}

function endedLabel(status: JobView["status"]): string {
  switch (status) {
    case "succeeded":
      return "已结束（成功）";
    case "failed":
      return "已结束（失败）";
    case "cancelled":
      return "已结束（已取消）";
    default:
      return "已结束（状态未知）";
  }
}

function listLabel(status: JobView["status"]): string {
  return status === "running" ? "运行中" : endedLabel(status);
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${String(minutes)} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${String(hours)} 小时` : `${String(hours)} 小时 ${String(rest)} 分钟`;
}

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 1 ? "刚刚" : `${String(minutes)} 分钟前`;
}

/** The newest actions in a log, for jobs that predate the in-memory list (e.g. after a restart). */
function recentFromLog(text: string): string[] {
  const actions: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0 && actions.length < JOB_RECENT_ACTIONS; index -= 1) {
    const line = lines[index] ?? "";
    const step = outputStep(line);
    if (step !== undefined) actions.unshift(step);
  }
  return actions;
}

const checkSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "任务 id；不填则列出最近的任务" })),
  tail: Type.Optional(
    Type.Number({ description: "需要原始日志时给出末尾行数；默认不返回日志，完整日志见返回的路径" }),
  ),
});
const stopSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "任务 id" })),
  all: Type.Optional(Type.Boolean({ description: "为 true 时停止当前助手所有正在运行的后台任务" })),
});

export const CHECK_JOB_LIST_LIMIT = 10;

/** Starts `command` as a background job; resolves with the tool's answer to the model. */
export type BackgroundStarter = (input: { command: string; title: string; host?: string }) => Promise<string>;

/**
 * Background runs for the bash and ssh tools (Claude Code's run_in_background): the call returns at
 * once and the job's end wakes the bot with its output, in the place the call was made from.
 */
export function backgroundStarter(runtime: JobRuntime, botId: string, roomId?: string): BackgroundStarter {
  return async ({ command, title, host }) => {
    // Reject before starting anything: a model-made pipe that only prints at the end would leave
    // the log empty for the whole run, and the job is going to bring the tail anyway.
    const pipe = bufferedPipeEnd(command);
    if (pipe !== undefined) {
      throw new Error(
        `后台命令不能用 | ${pipe} 收尾：管道末端要等命令结束才输出，日志会一直空着、最后一次性出现。后台任务会完整保存全部输出，结束时自动带上末尾日志。请去掉 | ${pipe} 后重试。`,
      );
    }
    // A nested background command keeps the group its background task was started from.
    const room = roomId ?? cardRoomFor(botId);
    const job = await runtime.start(botId, command, title, {
      ...(room === undefined ? {} : { roomId: room }),
      ...(host === undefined ? {} : { host }),
    });
    const where = job.machine === undefined ? "" : `，在 ${job.machine} 上`;
    return `已在后台启动「${job.title}」（任务 ${job.id}${where}）。结束时会自动叫醒你，带上输出和退出码；不要 sleep 或 check_job 等它。`;
  };
}

/** A foreground command that has run this long moves to the background once the owner writes. */
export const HAND_OFF_AFTER_MS = 10_000;
/** A foreground command with no explicit timeout moves to the background at this default limit. */
export const HAND_OFF_LIMIT_MS = 120_000;
const HAND_OFF_CHECK_MS = 1_000;
/** The job note shows 4000 characters of a result; keep the tail, where the error and exit status are. */
const NOTE_HEAD_CHARS = 1_000;
const NOTE_TAIL_CHARS = 2_800;

/** What a moved call's job says about itself: its title, the command, and the machine it runs on. */
export interface HandOffCall {
  title: string;
  command: string;
  /** Set when the command runs on a configured machine rather than the server. */
  machine?: string;
}

/** How a bot's own foreground commands move to the background (helpers have none). */
export interface ForegroundHandOff {
  /** An owner message is waiting for the running tools to return, and no approval card is open. */
  ownerWaiting(): boolean;
  /** An approval card is open for this bot, so the command has not started yet. */
  awaitingApproval?(): boolean;
  start(call: HandOffCall, run: TaskRunner): Promise<JobView>;
}

export function foregroundHandOff(runtime: JobRuntime, botId: string, ownerWaiting: () => boolean): ForegroundHandOff {
  return {
    // An open card is the owner's to answer first, and the command behind it has not started.
    ownerWaiting: () => ownerWaiting() && !runtime.awaitingApproval(botId),
    awaitingApproval: () => runtime.awaitingApproval(botId),
    start: (call, run) => {
      const room = cardRoomFor(botId);
      return runtime.startTask(botId, "shell", call.title, run, {
        ...(room === undefined ? {} : { roomId: room }),
        command: call.command,
        ...(call.machine === undefined ? {} : { machineName: call.machine }),
        handedOff: true,
      });
    },
  };
}

type CallResult = AgentToolResult<unknown>;
type CallUpdate = ((partial: CallResult) => void) | undefined;

function fitNote(text: string): string {
  if (text.length <= NOTE_HEAD_CHARS + NOTE_TAIL_CHARS) return text;
  const full = spillOutput(text);
  const where = full === undefined ? "" : `，全文在 ${full}`;
  return `${text.slice(0, NOTE_HEAD_CHARS)}\n[中间省略${where}]\n${text.slice(-NOTE_TAIL_CHARS)}`;
}

function resultOf(result: CallResult): TaskResult {
  const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
  const { details } = result;
  const exitCode = typeof details === "object" && details !== null && "exitCode" in details ? details.exitCode : undefined;
  const parsedExit = typeof exitCode === "number" ? exitCode : undefined;
  const failed = result.isError === true || (parsedExit !== undefined && parsedExit !== 0);
  return {
    status: failed ? "failed" : "succeeded",
    text: fitNote(text === "" ? "（无输出）" : text),
    ...(parsedExit !== undefined ? { exitCode: parsedExit } : {}),
  };
}

function lastLineOf(update: CallResult): string {
  const first = update.content[0];
  if (first?.type !== "text") return "";
  const lines = first.text.trimEnd().split("\n");
  return (lines[lines.length - 1] ?? "").trim();
}

/**
 * pi gives the owner's message to the model only after every running tool has returned, so a long
 * command kept them waiting until it ended. A call that has run HAND_OFF_AFTER_MS while a message
 * waits moves to the background instead: the same process goes on as a job, with the same time
 * limit and stoppable from the job bar, and the call returns so the model answers first. The job's
 * end wakes it with what the call would have returned. Nothing changes when nobody writes.
 */
export async function runHandingOff<R extends CallResult>(
  handOff: ForegroundHandOff | undefined,
  about: HandOffCall,
  signal: AbortSignal | undefined,
  onUpdate: CallUpdate,
  run: (signal: AbortSignal | undefined, onUpdate: CallUpdate) => Promise<R>,
  autoAfterMs?: number,
): Promise<R | ReturnType<typeof textToolResult>> {
  if (handOff === undefined) return run(signal, onUpdate);
  // The turn's stop reaches the call until it moves; after that, only the job's stop does.
  const own = new AbortController();
  const follow = (): void => own.abort();
  if (signal?.aborted === true) own.abort();
  else signal?.addEventListener("abort", follow, { once: true });
  let report: ((text: string) => void) | undefined;
  let lastLine = "";
  const call = run(own.signal, (update) => {
    if (report === undefined) {
      onUpdate?.(update);
      return;
    }
    const line = lastLineOf(update);
    if (line === "" || line === lastLine) return;
    lastLine = line;
    report(line);
  });
  const startedAt = Date.now();
  let ended = false;
  // Every call of a turn shares its signal; a listener left behind per command would pile up.
  const settle = (): void => {
    ended = true;
    signal?.removeEventListener("abort", follow);
  };
  const end = call.then(settle, settle);
  while (!ended) {
    await Promise.race([end, new Promise<void>((resolve) => { setTimeout(resolve, HAND_OFF_CHECK_MS); })]);
    if (ended || handOff.awaitingApproval?.() === true) continue;
    const elapsed = Date.now() - startedAt;
    const ownerTrigger = elapsed >= HAND_OFF_AFTER_MS && handOff.ownerWaiting();
    const limitTrigger = autoAfterMs !== undefined && elapsed >= autoAfterMs;
    if (!ownerTrigger && !limitTrigger) continue;
    let job: JobView;
    try {
      // Once this starts, the output goes to the job alone, even if the call ends meanwhile.
      job = await handOff.start(about, async (jobSignal, jobReport) => {
        report = jobReport;
        if (jobSignal.aborted) own.abort();
        else jobSignal.addEventListener("abort", () => own.abort(), { once: true });
        try {
          return resultOf(await call);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const match = /Command exited with code (\d+)/.exec(message);
          return {
            status: "failed",
            text: fitNote(message),
            ...(match !== null ? { exitCode: Number(match[1]) } : {}),
          };
        }
      });
    } catch {
      break; // No job could be made: the call goes on in the foreground.
    }
    signal?.removeEventListener("abort", follow);
    const seconds = String(Math.round((Date.now() - startedAt) / 1000));
    const note = ownerTrigger
      ? `命令跑了 ${seconds} 秒还没完，用户发来了新消息，它已转到后台接着跑（任务 ${job.id}），时限不变。跑完会自动叫醒你并带上输出；先回用户，不要重跑，也不要 sleep 或 check_job 等它。`
      : `命令超过两分钟还没完，已转到后台接着跑（任务 ${job.id}），到十分钟会自动停掉。跑完会自动叫醒你并带上输出；不要重跑，也不要 sleep 或 check_job 等它。`;
    return textToolResult(note, { jobId: job.id });
  }
  return call;
}

export interface JobToolOptions {
  /** Withdraw the questions this bot sent and stop the bots answering them; returns their names. */
  cancelSentAsks?: (botId: string) => string[];
}

export function createJobTools(
  runtime: JobRuntime,
  botId: string,
  options: JobToolOptions = {},
): ToolDefinition[] {
  return [
    defineTool({
      name: "check_job",
      label: "查看后台任务",
      description:
        "诊断一个后台任务（含后台子任务）：一行状态、最近几个动作、完整日志路径。只在用户问起或怀疑卡住时用，不要拿它轮询进度；任务结束会自动叫醒你。",
      parameters: checkSchema,
      async execute(_toolCallId, params) {
        const id = params.id?.trim();
        if (id === undefined || id === "") {
          const jobs = runtime.list(botId).slice(0, CHECK_JOB_LIST_LIMIT);
          if (jobs.length === 0) return textToolResult("没有后台任务");
          return textToolResult(
            jobs
              .map((job) => {
                const progress = job.progress === undefined ? "" : `（${job.progress}）`;
                return `${job.id} ${listLabel(job.status)}${progress}：${job.title}`;
              })
              .join("\n"),
          );
        }
        // Jobs are looked up by id across the store, so another bot's id must read as missing.
        const job = runtime.get(id);
        if (job === undefined || job.botId !== botId) throw new Error("找不到后台任务");
        const now = Date.now();
        const stats = job.status === "running" ? runtime.liveStats(id) : undefined;
        const waiting = job.status === "running" && runtime.awaitingApproval(botId);
        const raw = await runtime.log(id, params.tail ?? CHECK_JOB_LOG_LINES);
        let actions = runtime.recentSteps(id);
        // A finished helper's log is its answer, not a list of steps; only a running job's log
        // is a usable fallback (e.g. after a restart, when the in-memory actions are gone).
        if (actions.length === 0 && !(job.kind === "agent" && job.status !== "running")) {
          actions = recentFromLog(raw);
        }
        if (actions.length === 0 && job.progress !== undefined) actions = [job.progress];

        const lines = [statusLine(job, stats, waiting, now), `任务：${job.title}（${job.id}）`];
        if (job.command !== undefined && job.command !== "") {
          lines.push(`命令：${clip(job.command, COMMAND_MAX_CHARS)}`);
        }
        if (job.machine !== undefined) lines.push(`运行在：${job.machine}`);
        if (actions.length > 0) {
          lines.push("最近动作：");
          for (const action of actions.slice(-JOB_RECENT_ACTIONS)) lines.push(`- ${action}`);
        }
        const path = runtime.logPath(id);
        lines.push(path === undefined ? "完整日志：没有日志文件" : `完整日志：${path}`);
        const body = lines.join("\n");
        // The log stays available, but only on request: the diagnosis is what fits on one screen.
        if (params.tail === undefined) return textToolResult(body);
        return textToolResult(`${body}\n\n—— 原始日志 ——\n${keepTail(raw)}`);
      },
    }),
    defineTool({
      name: "stop_job",
      label: "停止后台任务",
      description:
        "停止一个正在运行的后台任务或后台子任务。all 为 true 时停掉当前助手所有正在跑的，连同它发出、对方还没回复的提问，不要拿它列出历史任务。",
      parameters: stopSchema,
      async execute(_toolCallId, params) {
        if (params.all === true) {
          const cancelled = options.cancelSentAsks?.(botId) ?? [];
          const running = runtime.list(botId).filter((job) => job.status === "running");
          if (running.length === 0 && cancelled.length === 0) return textToolResult("没有在跑的任务");
          const stopped: string[] = [];
          const failed: string[] = [];
          for (const job of running) {
            if (runtime.stop(job.id)) stopped.push(job.title);
            else failed.push(job.title);
          }
          const lines: string[] = [];
          if (stopped.length > 0) lines.push(`已停止：${stopped.join("、")}`);
          if (failed.length > 0) lines.push(`停不了：${failed.join("、")}`);
          if (cancelled.length > 0) lines.push(`已取消提问：${cancelled.join("、")}`);
          return textToolResult(lines.length > 0 ? lines.join("\n") : "没有在跑的任务");
        }
        const id = params.id?.trim() ?? "";
        if (id === "") throw new Error("需要任务 id");
        if (runtime.get(id)?.botId !== botId || !runtime.stop(id)) {
          throw new Error("任务不存在或已经结束");
        }
        return textToolResult("已请求停止后台任务");
      },
    }),
  ] as unknown as ToolDefinition[];
}
