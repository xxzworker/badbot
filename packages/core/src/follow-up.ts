import { stripSteerPrefix } from "./steer.js";
import { isJobMetaLine, isSeparatorLine, isWakeupFollowUp, JOB_DONE_DELIVERY_HINT } from "./wakeup-format.js";

export const ASK_FOLLOWUP_PREFIX = "[ASK] ";

/** Inbound text another bot delivered into this conversation. */
export const BOT_INBOUND_PREFIX = /^\[来自 ([^\]\n]+) 的消息\]\s*/;

/**
 * Owner-turn texts reach the session file with the steer marker and the date stamp in front,
 * so every fence check looks at the bare text (same idea as rooms/prompt.ts).
 */
function bareText(text: string): string {
  return stripSteerPrefix(text.trimStart());
}

export function isBotInboundText(text: string): boolean {
  return BOT_INBOUND_PREFIX.test(bareText(text));
}

/** Every [ASK] follow-up asks/runtime.ts writes names the other bot first; keep in step with it. */
const ASK_FOLLOWUP_SENDER = [
  /^(.+?) 回复了你的问题/,
  /^(.+?) 已经 \d+ 分钟没回复你的问题/,
  /^(.+?) 没能收到你的提问/,
  /^(.+?) 没有回复你的问题/,
  /^(.+?) 的运行被中止/,
  /发给 (.+?) 的提问/,
];

/**
 * Name of the other bot behind a bot-to-bot text. pi's session file keeps only the text, so
 * history read back after a restart recovers the sender from the fence core put on it.
 */
export function botMessageSenderName(text: string): string | undefined {
  const plain = bareText(text);
  const inbound = BOT_INBOUND_PREFIX.exec(plain)?.[1]?.trim();
  if (inbound !== undefined && inbound !== "") return inbound;
  if (!isAskFollowUp(plain)) return undefined;
  const body = plain.replace(/^\[ASK\]\s*/, "");
  for (const pattern of ASK_FOLLOWUP_SENDER) {
    const name = pattern.exec(body)?.[1]?.trim();
    if (name !== undefined && name !== "") return name;
  }
  return undefined;
}

export type FollowUpKind =
  | "job-finish"
  | "job-unknown"
  | "job-quiet"
  | "routine"
  | "wakeup"
  | "ask"
  | "other";

export function isAskFollowUp(text: string): boolean {
  const plain = bareText(text);
  return plain.startsWith(ASK_FOLLOWUP_PREFIX) || plain.startsWith("[ASK]");
}

export function followUpKind(text: string): FollowUpKind {
  const block = firstPrefixedBlock(text);
  if (isAskFollowUp(block)) return "ask";
  if (block.startsWith("[JOB:quiet]")) return "job-quiet";
  if (block.startsWith("[JOB:unknown]")) return "job-unknown";
  if (block.startsWith("[JOB:routine]")) return "routine";
  if (block.startsWith("[JOB:done]") || block.startsWith("[JOB]")) return "job-finish";
  if (isWakeupFollowUp(block)) return "wakeup";
  return "other";
}

export function allowsSilence(kind: FollowUpKind): boolean {
  return kind === "wakeup" || kind === "routine" || kind === "other";
}

/** Origin Web Push / Telegram / Feishu already send when no live client is watching. */
export function followUpOrigin(kind: FollowUpKind): "job" | "wakeup" | undefined {
  switch (kind) {
    case "job-finish":
    case "job-unknown":
    case "job-quiet":
    case "ask":
      return "job";
    case "routine":
    case "wakeup":
      return "wakeup";
    default:
      return undefined;
  }
}

export function isProactiveOrigin(origin: string | undefined): boolean {
  return origin === "wakeup" || origin === "job";
}

function isJobEnd(kind: FollowUpKind): boolean {
  return kind === "job-finish" || kind === "job-unknown";
}

interface ParsedJobEnd {
  title: string;
  status: string;
  duration: string | undefined;
  logLine: string | undefined;
  kind: "job-finish" | "job-unknown";
}

function parseJobEndBlock(block: string, kind: "job-finish" | "job-unknown"): ParsedJobEnd {
  if (kind === "job-unknown") {
    const header = block.split(/\r?\n/, 1)[0] ?? block;
    const parsed = header.match(/^\[JOB(?::unknown)?\]\s*(.+?)\s+状态未知/);
    return {
      title: (parsed?.[1] ?? jobTitleFromHeader(header)).trim() || "后台任务",
      status: "未知",
      duration: undefined,
      logLine: undefined,
      kind,
    };
  }
  const header = block.split(/\r?\n/, 1)[0] ?? block;
  const parsed = header.match(/^\[JOB(?::done)?\]\s*(.+?)\s+结束（([^）]*)）/);
  const title = (parsed?.[1] ?? jobTitleFromHeader(header)).trim() || "后台任务";
  const inner = parsed?.[2] ?? "";
  const status = (inner.split("，")[0] ?? "").trim() || "成功";
  const duration = inner.match(/用时\s*([^，]+)/)?.[1]?.trim();
  const logLine = lastLogLine(block);
  return { title, status, duration, logLine, kind };
}

function isSuccessStatus(status: string): boolean {
  return status === "成功";
}

function formatSingleJob(job: ParsedJobEnd): string {
  if (job.kind === "job-unknown") {
    return `后台任务「${job.title}」状态未知（服务重启时仍在运行）`;
  }
  const outcome = jobOutcome(job.status);
  const withDuration = job.duration === undefined || job.duration === "" ? "" : `用时 ${job.duration}`;
  const detail = (job.status === "成功" || outcome === "已结束" ? [job.status, withDuration] : [withDuration])
    .filter((part) => part !== "")
    .join("，");
  const suffix = job.logLine === undefined ? "" : `：${clipText(job.logLine, 80)}`;
  return `后台任务「${job.title}」${outcome}${detail === "" ? "" : `（${detail}）`}${suffix}`;
}

function formatSuccessBatch(jobs: ParsedJobEnd[]): string {
  const MAX_LISTED = 3;
  const MAX_NAME_LEN = 12;
  const truncateName = (name: string): string =>
    name.length <= MAX_NAME_LEN ? name : name.slice(0, MAX_NAME_LEN - 1) + "…";
  const names = jobs.map((j) => truncateName(j.title));
  if (names.length <= MAX_LISTED) {
    return `后台任务「${names.join("」「")}」已完成`;
  }
  const shown = names.slice(0, MAX_LISTED);
  return `后台任务「${shown.join("」「")}」等 ${jobs.length} 项已完成`;
}

/**
 * One owner-facing line per background job that ended. It is shown when the bot is handed the
 * result, before whatever the bot says: whether the chat shows a job ended must not depend on
 * the reply (a reply in text used to leave no line, a silent or tool-first one did).
 *
 * When multiple jobs arrive together: successes are consolidated into one summary line, while
 * failures, cancellations, and unknowns remain visible individually with their details.
 */
export function jobEndLines(text: string): string[] {
  const parsed: ParsedJobEnd[] = [];
  for (const block of prefixedBlocks(text)) {
    const kind = followUpKind(block);
    if (kind === "job-finish" || kind === "job-unknown") {
      parsed.push(parseJobEndBlock(block, kind));
    }
  }
  const [head] = parsed;
  if (head === undefined) return [];
  if (parsed.length === 1) return [formatSingleJob(head)];

  const successes = parsed.filter((j) => j.kind === "job-finish" && isSuccessStatus(j.status));
  const nonSuccesses = parsed.filter((j) => j.kind === "job-unknown" || !isSuccessStatus(j.status));

  const lines: string[] = [];
  const [onlySuccess] = successes;
  if (onlySuccess !== undefined && successes.length === 1) {
    lines.push(formatSingleJob(onlySuccess));
  } else if (successes.length > 1) {
    lines.push(formatSuccessBatch(successes));
  }
  for (const job of nonSuccesses) {
    lines.push(formatSingleJob(job));
  }
  return lines;
}

/**
 * Owner-facing line when the model answers NO_REPLY or empty on a never-silent
 * follow-up. Undefined when silence is still allowed (wakeups) or the line is already
 * in the chat (a job's end, see jobEndLines).
 */
export function fallbackReply(text: string): string | undefined {
  for (const block of prefixedBlocks(text)) {
    const kind = followUpKind(block);
    if (allowsSilence(kind) || isJobEnd(kind)) continue;
    const line = templateFor(kind, block);
    if (line !== undefined && line.trim() !== "") return line;
  }
  return undefined;
}

export function clipText(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

function firstPrefixedBlock(text: string): string {
  return prefixedBlocks(text)[0] ?? text.trim();
}

function prefixedBlocks(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  const parts = trimmed.split(/(?=\[(?:JOB(?::[a-z]+)?|ASK)\] |\[WAKEUP\])/).map((part) => part.trim()).filter((part) => part !== "");
  return parts.length > 0 ? parts : [trimmed];
}

/** Successful ask follow-up, with or without the `[ASK]` fence. The folded thread already shows this. */
const ASK_SUCCESS_REPLY = /^(?:\[ASK\]\s*)?.+? 回复了你的问题「[^」]*」：/;

export function isAskSuccessReplyBody(text: string): boolean {
  return ASK_SUCCESS_REPLY.test(text.trim());
}

function templateFor(kind: FollowUpKind, block: string): string | undefined {
  switch (kind) {
    case "job-finish":
      return jobFinishTemplate(block);
    case "job-unknown":
      return jobUnknownTemplate(block);
    case "job-quiet":
      return jobQuietTemplate(block);
    case "ask": {
      const body = block.replace(/^\[ASK\]\s*/, "").trim();
      // Failures stay as a short owner-facing line. A successful reply's body belongs in the thread.
      if (body === "" || isAskSuccessReplyBody(body)) return undefined;
      return body;
    }
    default:
      return undefined;
  }
}

/** Verb for the job's real ending: only a successful job may be called done. */
function jobOutcome(status: string): string {
  switch (status) {
    case "成功":
      return "已完成";
    case "失败":
      return "失败了";
    case "已取消":
      return "已取消";
    case "未知":
      return "状态未知";
    default:
      return "已结束";
  }
}

function jobFinishTemplate(block: string): string {
  const header = block.split(/\r?\n/, 1)[0] ?? block;
  const parsed = header.match(/^\[JOB(?::done)?\]\s*(.+?)\s+结束（([^）]*)）/);
  const title = (parsed?.[1] ?? jobTitleFromHeader(header)).trim() || "后台任务";
  const inner = parsed?.[2] ?? "";
  const status = (inner.split("，")[0] ?? "").trim() || "成功";
  const duration = inner.match(/用时\s*([^，]+)/)?.[1]?.trim();
  const logLine = lastLogLine(block);
  const outcome = jobOutcome(status);
  const withDuration = duration === undefined || duration === "" ? "" : `用时 ${duration}`;
  // "已完成（失败）" read as if the job had succeeded; the parenthesis carries the status only
  // when the verb does not already say it.
  const detail = (status === "成功" || outcome === "已结束" ? [status, withDuration] : [withDuration])
    .filter((part) => part !== "")
    .join("，");
  const suffix = logLine === undefined ? "" : `：${clipText(logLine, 80)}`;
  return `后台任务「${title}」${outcome}${detail === "" ? "" : `（${detail}）`}${suffix}`;
}

function jobUnknownTemplate(block: string): string {
  const header = block.split(/\r?\n/, 1)[0] ?? block;
  const parsed = header.match(/^\[JOB(?::unknown)?\]\s*(.+?)\s+状态未知/);
  const title = (parsed?.[1] ?? jobTitleFromHeader(header)).trim() || "后台任务";
  return `后台任务「${title}」状态未知（服务重启时仍在运行）`;
}

function jobQuietTemplate(block: string): string {
  const header = block.split(/\r?\n/, 1)[0] ?? block;
  const parsed = header.match(/^\[JOB:quiet\]\s*(.+?)（[^）]*）已经\s*(\d+)\s*分钟/);
  const title = parsed?.[1]?.trim() || "后台任务";
  return `后台任务「${title}」已经 ${parsed?.[2] ?? "15"} 分钟没有新输出，仍在运行`;
}

function jobTitleFromHeader(header: string): string {
  return header
    .replace(/^\[JOB(?::(?:done|quiet|unknown))?\]\s*/, "")
    .replace(/\s*结束(?:（.*）)?$/, "")
    .replace(/\s*状态未知.*$/, "")
    .replace(/\s*（[^）]+）仍在运行.*$/, "")
    .trim();
}

function lastLogLine(block: string): string | undefined {
  const lines = block
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line !== "" && line !== JOB_DONE_DELIVERY_HINT && !isJobMetaLine(line) && !isSeparatorLine(line));
  const last = lines.at(-1);
  return last === undefined || last === "" ? undefined : last;
}
