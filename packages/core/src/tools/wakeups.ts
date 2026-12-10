import { defineTool } from "@earendil-works/pi-coding-agent";
import type { WakeupView } from "@pibot/protocol";
import { Type } from "typebox";
import { defaultRoutineName, routineDisplayName, UPDATE_ROUTINE_TOOL_NAME } from "../routine.js";
import type { AddTimerInput, AddTimerResult, UpdateTimerInput, UpdateTimerResult } from "../timers/scheduler.js";
import type { Timer } from "../timers/types.js";
import { formatDays } from "../timers/days.js";
import { formatWakeupWhen, pendingWakeups } from "../wakeup-format.js";
import { textToolResult } from "./result.js";

const routineSchema = Type.Object({
  action: Type.String({
    description: "create | get | update | pause | resume | delete | list",
  }),
  id: Type.Optional(Type.String({ description: "任务 id，get/update/pause/resume/delete 必填" })),
  name: Type.Optional(Type.String({ description: "短名称；缺省取提示词前 20 字" })),
  prompt: Type.Optional(
    Type.String({ description: "要达成什么；最后一行写结果交给谁、没新情况怎么办" }),
  ),
  in: Type.Optional(Type.String({ description: "相对时长：30m、2h" })),
  at: Type.Optional(Type.String({ description: "YYYY-MM-DD HH:MM，或 HH:MM 表示下一个这个钟点" })),
  every: Type.Optional(Type.String({ description: "重复间隔，如 1d、2h" })),
  days: Type.Optional(
    Type.String({ description: "配合 at：1-5 工作日，6,7 周末（1=周一）" }),
  ),
  times: Type.Optional(
    Type.Integer({ description: "重复任务跑几次就自动结束" }),
  ),
});

type RoutineAction = "create" | "get" | "update" | "pause" | "resume" | "delete" | "list";

function parseAction(value: string): RoutineAction {
  switch (value.trim()) {
    case "create":
    case "get":
    case "update":
    case "pause":
    case "resume":
    case "delete":
    case "list":
      return value.trim() as RoutineAction;
    default:
      throw new Error("action 必须是 create、get、update、pause、resume、delete 或 list");
  }
}

export interface WakeupToolDeps {
  botId: string;
  add: (input: AddTimerInput) => Promise<AddTimerResult>;
  cancel: (id: string) => Promise<boolean>;
  list: (botId: string) => Promise<Timer[]>;
  get: (id: string) => Promise<Timer | undefined>;
  update: (id: string, input: UpdateTimerInput) => Promise<UpdateTimerResult>;
  onChange: (wakeups: WakeupView[]) => void;
  /** When set, the tool may only get/update/pause/resume/delete this id. */
  selfOnlyId?: string;
}

async function currentWakeups(deps: WakeupToolDeps): Promise<WakeupView[]> {
  return pendingWakeups(await deps.list(deps.botId));
}

/** "每 2 小时" / "每周一、周三" / "一次": the list says when it comes back, not just "重复". */
function repeatLabel(wakeup: { repeatMs?: number; days?: number[] }): string {
  if (wakeup.days !== undefined && wakeup.days.length > 0) {
    // 每天 is stored as all seven weekdays; spelling them out costs tokens and reads oddly.
    if (new Set(wakeup.days).size === 7) return "每天";
    return `每${formatDays(wakeup.days)}`;
  }
  if (wakeup.repeatMs !== undefined) {
    const minutes = Math.round(wakeup.repeatMs / 60_000);
    if (minutes % 1440 === 0) return `每 ${String(minutes / 1440)} 天`;
    if (minutes % 60 === 0) return `每 ${String(minutes / 60)} 小时`;
    return `每 ${String(minutes)} 分钟`;
  }
  return "一次";
}

function formatOne(wakeup: WakeupView): string {
  const name = wakeup.name ?? defaultRoutineName(wakeup.note);
  const repeat = `（${repeatLabel(wakeup)}）`;
  const paused = wakeup.paused === true ? "（已暂停）" : "";
  const last =
    wakeup.lastFiredAt !== undefined ? `（上次 ${formatWakeupWhen(wakeup.lastFiredAt)}）` : "";
  const failed =
    wakeup.lastError !== undefined && wakeup.lastError !== ""
      ? `（上次失败：${wakeup.lastError}）`
      : "";
  const result =
    wakeup.lastResult !== undefined && wakeup.lastResult !== ""
      ? `（上次结果：${wakeup.lastResult}）`
      : "";
  return `- ${wakeup.id} ${formatWakeupWhen(wakeup.at)}${repeat}${paused}${last}${failed}${result}：${name}`;
}

function formatList(wakeups: WakeupView[]): string {
  if (wakeups.length === 0) return "没有待处理的定时任务";
  return wakeups.map(formatOne).join("\n");
}

function formatGet(timer: Timer): string {
  const lines = [
    `id: ${timer.id}`,
    `name: ${routineDisplayName(timer)}`,
    `prompt:`,
    timer.note,
    `频率: ${repeatLabel(timer)}`,
    `下次: ${formatWakeupWhen(timer.dueAt)}`,
  ];
  if (timer.maxRuns !== undefined) {
    lines.push(`次数: 已跑 ${String(timer.runs)}/${String(timer.maxRuns)} 次，跑完自动结束`);
  }
  if (timer.paused === true) lines.push("暂停: 是");
  if (timer.lastResult !== undefined && timer.lastResult !== "") {
    lines.push(`上次结果: ${timer.lastResult}`);
  }
  return lines.join("\n");
}

function assertWritable(deps: WakeupToolDeps, id: string): void {
  if (deps.selfOnlyId !== undefined && id !== deps.selfOnlyId) {
    throw new Error("只能改正在运行的这一条定时任务");
  }
}

async function ownedTimer(deps: WakeupToolDeps, id: string): Promise<Timer> {
  assertWritable(deps, id);
  const timer = await deps.get(id);
  if (timer === undefined || timer.botId !== deps.botId) throw new Error("没有这条定时任务");
  return timer;
}

function requireId(id: string | undefined): string {
  const trimmed = id?.trim() ?? "";
  if (trimmed === "") throw new Error("请提供 id");
  return trimmed;
}

async function notify(deps: WakeupToolDeps): Promise<WakeupView[]> {
  const wakeups = await currentWakeups(deps);
  deps.onChange(wakeups);
  return wakeups;
}

export function createUpdateRoutineTool(deps: WakeupToolDeps) {
  return defineTool({
    name: UPDATE_ROUTINE_TOOL_NAME,
    label: "定时任务",
    description:
      "创建、查看、修改、暂停、恢复或删除定时任务。提示词写要做什么，不要写死工具调用。改之前先 get。create 需要 prompt 和 in 或 at。本会话没读过 routines 技能就先读再建。",
    parameters: routineSchema,
    async execute(_toolCallId, params) {
      const action = parseAction(params.action);
      switch (action) {
        case "create":
          return executeCreate(deps, params);
        case "get":
          return executeGet(deps, params.id);
        case "update":
          return executeUpdate(deps, params);
        case "pause":
          return executePause(deps, params.id, true);
        case "resume":
          return executePause(deps, params.id, false);
        case "delete":
          return executeDelete(deps, params.id);
        case "list":
          return executeList(deps);
      }
    },
  });
}

async function executeCreate(
  deps: WakeupToolDeps,
  params: {
    name?: string;
    prompt?: string;
    in?: string;
    at?: string;
    every?: string;
    days?: string;
    times?: number;
  },
) {
  if (deps.selfOnlyId !== undefined) {
    throw new Error("不能创建新的定时任务");
  }
  const prompt = params.prompt?.trim() ?? "";
  if (prompt === "") {
    throw new Error("prompt 不能为空");
  }
  const when = params.at?.trim() || params.in?.trim();
  if (when === undefined || when === "") {
    throw new Error("请提供 in（如 30m）或 at（YYYY-MM-DD HH:MM）");
  }
  const input: AddTimerInput = { botId: deps.botId, when, note: prompt };
  const name = params.name?.trim();
  if (name !== undefined && name !== "") {
    input.name = name;
  }
  const every = params.every?.trim();
  if (every !== undefined && every !== "") {
    input.repeat = every;
  }
  const days = params.days?.trim();
  if (days !== undefined && days !== "") {
    input.days = days;
  }
  if (params.times !== undefined) {
    input.maxRuns = params.times;
  }
  const added = await deps.add(input);
  if (!added.ok) {
    throw new Error(added.error);
  }
  await notify(deps);
  const display = routineDisplayName(added.timer);
  return textToolResult(
    `已设定时任务 ${display}，${formatWakeupWhen(added.timer.dueAt)} 跑${endingOf(added.timer)}，结果交回本聊天`,
  );
}

async function executeGet(deps: WakeupToolDeps, id: string | undefined) {
  const timerId = requireId(id);
  const timer = await ownedTimer(deps, timerId);
  return textToolResult(formatGet(timer));
}

async function executeUpdate(
  deps: WakeupToolDeps,
  params: {
    id?: string;
    name?: string;
    prompt?: string;
    in?: string;
    at?: string;
    every?: string;
    days?: string;
    times?: number;
  },
) {
  const timerId = requireId(params.id);
  const before = await ownedTimer(deps, timerId);
  const patch: UpdateTimerInput = {};
  const name = params.name?.trim();
  if (name !== undefined && name !== "") patch.name = name;
  const prompt = params.prompt?.trim();
  if (prompt !== undefined && prompt !== "") patch.note = prompt;
  const when = params.at?.trim() || params.in?.trim();
  if (when !== undefined && when !== "") patch.when = when;
  const every = params.every?.trim();
  if (every !== undefined && every !== "") patch.repeat = every;
  const days = params.days?.trim();
  if (days !== undefined) {
    patch.days = days === "" ? null : days;
  }
  if (params.times !== undefined) {
    patch.maxRuns = params.times;
  }
  if (
    patch.name === undefined &&
    patch.note === undefined &&
    patch.when === undefined &&
    patch.repeat === undefined &&
    patch.days === undefined &&
    patch.maxRuns === undefined
  ) {
    throw new Error("请提供要改的字段");
  }
  const updated = await deps.update(timerId, patch);
  if (!updated.ok) {
    throw new Error(updated.error);
  }
  await notify(deps);
  const display = routineDisplayName(updated.timer);
  const done = `已改定时任务 ${display}，${formatWakeupWhen(updated.timer.dueAt)} 跑${endingOf(updated.timer)}，结果交回本聊天`;
  // The old prompt is gone from the store; the reply keeps it, so a bad rewrite can be undone.
  return textToolResult(
    patch.note === undefined || patch.note === before.note ? done : `${done}
原 prompt（改错了可照此改回）：
${before.note}`,
  );
}

/** "，跑 3 次后自动结束" when the routine has a fixed end condition. */
function endingOf(timer: { maxRuns?: number }): string {
  return timer.maxRuns === undefined ? "" : `，跑 ${String(timer.maxRuns)} 次后自动结束`;
}

async function executePause(deps: WakeupToolDeps, id: string | undefined, paused: boolean) {
  const timerId = requireId(id);
  await ownedTimer(deps, timerId);
  const updated = await deps.update(timerId, { paused });
  if (!updated.ok) {
    throw new Error(updated.error);
  }
  await notify(deps);
  return textToolResult(paused ? "已暂停定时任务" : "已恢复定时任务");
}

async function executeDelete(deps: WakeupToolDeps, id: string | undefined) {
  const timerId = requireId(id);
  const timer = await ownedTimer(deps, timerId);
  const ok = await deps.cancel(timerId);
  if (!ok) {
    throw new Error("没有这条待处理的定时任务");
  }
  await notify(deps);
  // A delete cannot be taken back; the reply is the only copy left, kept so it can be recreated.
  return textToolResult(`已删除定时任务。原内容如下，误删可照此重建：
${formatGet(timer)}`);
}

async function executeList(deps: WakeupToolDeps) {
  if (deps.selfOnlyId !== undefined) {
    const timer = await deps.get(deps.selfOnlyId);
    if (timer === undefined || timer.botId !== deps.botId || timer.status !== "pending") {
      return textToolResult("没有待处理的定时任务");
    }
    return textToolResult(formatList(pendingWakeups([timer])));
  }
  const wakeups = await currentWakeups(deps);
  return textToolResult(formatList(wakeups));
}

export function createWakeupTools(deps: WakeupToolDeps) {
  return [createUpdateRoutineTool(deps)];
}
