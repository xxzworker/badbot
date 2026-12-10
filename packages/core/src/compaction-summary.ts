import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  getLatestCompactionEntry,
  serializeConversation,
  type CompactionResult,
  type InlineExtension,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { PLAN_REMINDER_CUSTOM_TYPE } from "./plan.js";
import { UNARMED_PROMISE_CUSTOM_TYPE } from "./later-promise.js";
import { redactSecrets } from "./remote/output.js";
import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "./runtime-context.js";

type Preparation = SessionBeforeCompactEvent["preparation"];
type SummaryMessage = Preparation["messagesToSummarize"][number];
type SummaryRequest = (model: Model<string>, context: Context, signal: AbortSignal) => Promise<AssistantMessage>;

/** Who the summary is for. Both parts are optional: a subagent session has neither. */
export interface CompactionContext {
  /** Name, persona and what the owner wrote about themselves. */
  identity?: string;
  /** The long-term memory snapshot; undefined when the bot has no memory tool. */
  memory?: string;
}

export interface CompactionSummaryDeps {
  /** The summary request; undefined until the session exists. */
  complete(): SummaryRequest | undefined;
  context?: () => CompactionContext;
  now?: () => number;
}

/** Summary section the bot later saves to memory with its own tool. */
export const COMPACTION_TO_MEMORY_SECTION = "待存记忆";

/** Summary section that keeps the owner's standing requests and corrections word for word. */
export const COMPACTION_REQUESTS_SECTION = "用户的要求和更正";

const SYSTEM_PROMPT = [
  "你在给一个长期在线的助手写交接摘要。它下次醒来时只看得到这份摘要和最近几轮原文，要靠它接着和同一个用户相处、把没做完的事做完。",
  "只输出摘要本身：不要续写对话，不要回答对话里的问题，不要调用工具。",
].join("\n");

function sections(withMemory: boolean): string {
  return [
    "## 还欠着的",
    "答应了还没做完的事、在等用户回复或确认的事、在跑的后台任务和提醒。每条写清楚是什么、做到哪、下一步；任务 id、文件路径、链接、数字照抄（密钥类除外，见规则）。",
    "在等用户回复、确认或决定的事，每条末尾都标「（首次 MM-DD）」：上一份摘要里标过的照抄原日期，没标过的标今天。上一份摘要里已经有、这段对话里用户还是没回应的，不再单列，合成一行「仍未回：问题甲（首次 MM-DD）；问题乙（首次 MM-DD）」放在本节最后；首次日期离今天超过 7 天的删掉。答应了正在做的事、在跑的后台任务不算在等回复，照常写，不标日期。做完的、作废的、用户已经回应的删掉。",
    "",
    `## ${COMPACTION_REQUESTS_SECTION}`,
    "用户在这段对话里提出、之后还要一直照着做的长期要求和限制，以及中途的更正。一条一行，用户原话照抄，不要转述；改过的写成「原来的 → 现在的」，例如「预算 120 → 135」。被用户推翻或已经用不上的删掉。只管一件事的一次性指令（例如「先压缩上下文」「让 X 去做」「push 一下」）不写：做完了就不留，没做完的写进「还欠着的」。只列要求和更正，不抄整段对话。",
    "",
    "## 用户近况",
    "用户最近在忙、在意、在烦的事，以及这段对话里流露的语气和偏好。只留现在还相关的。",
    "",
    "## 聊过的事",
    "一行一件：「日期 · 话题 · 结论或停在哪」。已经了结、不太会再提的合并成一句或删掉，原文以后能用 session_search 搜到。",
    "",
    "## 群里",
    "按群分开：群名、在做什么、这个助手负责哪块、停在哪。没有群聊的事就不写这一节，标题也不要。",
    ...(withMemory
      ? [
          "",
          `## ${COMPACTION_TO_MEMORY_SECTION}`,
          "应该长期记住、但「已有的长期记忆」里还没有的：用户给的长期要求和偏好、关于用户的稳定事实、分派给这个助手的长期职责。每条前面标 [用户]（关于用户本人，所有助手共享）或 [自己]（这个助手自己的职责和做事约定）。只列用户明确说过的，不要猜；记忆里已经有的不要再列；被用户收回的删掉。",
        ]
      : []),
  ].join("\n");
}

function rules(): string {
  return [
    "规则：",
    "- 用中文。「群里」没有内容就整节省掉；别的节没有内容写「无」。",
    "- 上一份摘要里仍然有效的保留；做完、作废、被用户推翻的删掉。",
    "- 密码、令牌、API key、私钥、订阅链接、当凭据用的 uuid（比如代理节点的 uuid）都不写值，只写在哪里、什么时候给过，例如「x-ui 面板密码：用户 11-16 在对话里给过」；对话里已经换成「〔…原文略〕」的也只写线索。任务 id 不算密钥，照抄。",
    "- 已有的长期记忆每轮都在助手的提示词里，摘要里不要重复。",
    "- 不抄工具输出和日志，不写已经做完的步骤流水账。",
    `- 越短越好，整份尽量不超过两千字；「${COMPACTION_REQUESTS_SECTION}」一节例外，原话不要为了省字删改。`,
  ].join("\n");
}

/** The whole request text: conversation, previous summary, then the format. */
export function compactionRequest(input: {
  conversation: string;
  previousSummary?: string;
  splitTurn: boolean;
  context: CompactionContext;
  /** Today, for the "first asked" dates; defaults to now. */
  now?: number;
}): string {
  const identity = input.context.identity?.trim() ?? "";
  const memory = input.context.memory;
  return [
    ...(identity === "" ? [] : [`<assistant>\n${identity}\n</assistant>`]),
    ...(memory === undefined ? [] : [`<memory>\n${memory.trim() === "" ? "（还没有）" : memory.trim()}\n</memory>`]),
    `<conversation>\n${input.conversation}\n</conversation>`,
    ...(input.previousSummary === undefined ? [] : [`<previous-summary>\n${input.previousSummary}\n</previous-summary>`]),
    [
      `把对话${input.previousSummary === undefined ? "" : "和上一份摘要"}合成一份新的摘要。今天是 ${isoDay(input.now ?? Date.now())}。`,
      ...(identity === "" ? [] : ["<assistant> 是这个助手的身份和职责，按它判断什么值得留。"]),
      ...(memory === undefined ? [] : ["<memory> 是它已有的长期记忆。"]),
      ...(input.splitTurn ? ["对话最后一段是一轮还没做完的工作的开头，后半段保留在原文里，不用复述。"] : []),
      "按下面的格式写：",
      "",
      sections(memory !== undefined),
      "",
      rules(),
    ].join("\n"),
  ].join("\n\n");
}

function isoDay(at: number): string {
  const date = new Date(at);
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * Hidden notes that only nudge the bot. They hold no owner words and nothing the summary keeps
 * (the plan and the capabilities are sent again after a compaction), but pi hands every custom
 * message to the summarizer as "[User]:", so they came back as things the owner had said.
 * Two types are spelled out: "progress_reminder" is PROGRESS_NUDGE_CUSTOM_TYPE (session-events.ts
 * imports this module, so importing it back would be a cycle) and "compaction_reminder" is the note
 * session-runtime.ts sends after each compaction; compaction.test.ts sends both for real. Everything
 * else stays, ask_bot notes and reactions included; an ask_user answer is a user message.
 */
function isNudge(message: SummaryMessage): boolean {
  if (message.role !== "custom") return false;
  return [
    "progress_reminder",
    PLAN_REMINDER_CUSTOM_TYPE,
    UNARMED_PROMISE_CUSTOM_TYPE,
    RUNTIME_CONTEXT_CUSTOM_TYPE,
    "compaction_reminder",
  ].includes(message.customType);
}

/** The value after a password or token word: `密码是 x`, `password: x`, `"token":"x"`, `KEY=x`. */
const SECRET_VALUE = String.raw`[A-Za-z0-9_\-+/=.!@#$%^&*~]`;
const SECRET_PATTERNS: readonly { kind: string; pattern: RegExp }[] = [
  { kind: "API key", pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})/g },
  { kind: "令牌", pattern: /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g },
  // A proxy share link is the credential itself.
  { kind: "节点链接", pattern: /\b(?:vless|vmess|trojan|ssr?|hysteria2?|hy2|tuic):\/\/\S+/gi },
  { kind: "密码", pattern: /(?<=:\/\/[^\s/:@]+:)[^\s/@]+(?=@)/g },
  {
    kind: "密码",
    pattern: new RegExp(
      String.raw`(?<=(?:密码|口令|密钥|(?<![A-Za-z])(?:pass(?:word|wd)|pwd|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key))["'\`]?\s*(?:是|为|[:：=])\s*["'\`「“]?|(?:密码|口令|密钥)\s*["'\`「“]|(?:密码|口令|密钥)\s+(?=[A-Za-z0-9]))${SECRET_VALUE}{4,}`,
      "gi",
    ),
  },
  { kind: "令牌", pattern: new RegExp(String.raw`(?<=(?<![A-Za-z])token["'\`]?\s*[:：=]\s*["'\`]?)${SECRET_VALUE}{12,}`, "gi") },
  // Named as a uuid (a proxy node's); a task id is copied as it is.
  { kind: "uuid", pattern: /(?<=uuid[^0-9a-f\n]{0,6})[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi },
];

/**
 * Secrets the summary must not carry: it is in every later prompt and in the session file, and
 * the summarizer copied long random strings wrong besides. Only what a pattern can tell; the
 * prompt asks for the rest (subscription links, passwords said in passing) by name.
 */
export function redactSummarySecrets(text: string): string {
  let result = redactSecrets(text);
  for (const { kind, pattern } of SECRET_PATTERNS) result = result.replace(pattern, `〔${kind}，原文略〕`);
  return result;
}

/** What the summarizer reads: the conversation without the nudges, secrets masked. */
export function summaryConversation(messages: readonly SummaryMessage[]): string {
  return redactSummarySecrets(serializeConversation(convertToLlm(messages.filter((message) => !isNudge(message)))));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_ASKED = /[（(]首次\s*(\d{1,2})-(\d{1,2})[）)]/;

/** Days since a "（首次 MM-DD）" mark, reading MM-DD as the latest such day not after now. */
function daysSinceAsked(item: string, now: number): number | undefined {
  const match = FIRST_ASKED.exec(item);
  if (match === null) return undefined;
  const today = new Date(now);
  const asked = new Date(today.getFullYear(), Number(match[1]) - 1, Number(match[2]));
  if (asked.getTime() > now + DAY_MS) asked.setFullYear(asked.getFullYear() - 1);
  return Math.floor((now - asked.getTime()) / DAY_MS);
}

/** A "waiting on the owner" item first asked more than 7 days ago leaves the summary. */
function isStale(item: string, now: number): boolean {
  return (daysSinceAsked(item, now) ?? 0) > 7;
}

function withoutStaleItems(line: string, now: number): string | undefined {
  const merged = /^(\s*(?:[-*]\s*)?(?:\*\*)?仍未回(?:\*\*)?[:：]\s*)(.*)$/.exec(line);
  if (merged === null) return isStale(line, now) ? undefined : line;
  const items = (merged[2] ?? "").split(/[；;]/).filter((item) => item.trim() !== "" && !isStale(item, now));
  return items.length === 0 ? undefined : `${merged[1] ?? ""}${items.map((item) => item.trim()).join("；")}`;
}

/** An empty 「群里」 reads "无", "无群聊，全程私聊。" and the like. */
function isEmptyRoomSection(body: string): boolean {
  const text = body.replace(/[\s\-*—。.，,；;：:、！!]/g, "");
  return text === "" || (/^(?:无|没有|暂无)/.test(text) && text.length <= 20);
}

/**
 * The summary as stored: secrets masked, an empty 「群里」 dropped, and 「还欠着的」 items still
 * waiting on the owner a week after they were first asked dropped. The prompt asks for all
 * three; this holds when the model does not.
 */
export function finishSummary(summary: string, now: number): string {
  const parts = redactSummarySecrets(summary).split(/^(?=## )/m);
  const kept = parts.flatMap((part) => {
    const heading = /^## (.+)$/m.exec(part)?.[1]?.trim();
    if (heading === "群里" && isEmptyRoomSection(part.replace(/^## .*$/m, ""))) return [];
    if (heading !== "还欠着的") return [part];
    const lines = part.split("\n").flatMap((line) => {
      const left = withoutStaleItems(line, now);
      return left === undefined ? [] : [left];
    });
    return [lines.join("\n")];
  });
  return kept.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/** pibot's summary of what pi prepared. Any failure is undefined, never a throw. */
async function summarize(
  deps: CompactionSummaryDeps,
  complete: SummaryRequest,
  model: Model<string>,
  preparation: Preparation,
  signal: AbortSignal,
): Promise<CompactionResult | undefined> {
  try {
    const now = deps.now?.() ?? Date.now();
    const conversation = summaryConversation([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]);
    const text = compactionRequest({
      conversation,
      ...(preparation.previousSummary === undefined
        ? {}
        : { previousSummary: redactSummarySecrets(preparation.previousSummary) }),
      splitTurn: preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0,
      context: deps.context?.() ?? {},
      now,
    });
    const message = await complete(
      model,
      { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user", content: text, timestamp: Date.now() }] },
      signal,
    );
    // A summary cut off at the output cap would become the checkpoint every later turn builds on.
    if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
      return undefined;
    }
    if (message.content.some((block) => block.type === "toolCall")) return undefined;
    const summary = finishSummary(
      message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
      now,
    );
    if (summary === "") return undefined;
    return {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage: message.usage,
    };
  } catch {
    return undefined;
  }
}

/** A summary written off the critical path, handed to pi at a later compaction check. */
interface Background {
  /** The latest compaction entry the summary continues from; undefined before the first one. */
  base: string | undefined;
  firstKeptEntryId: string;
  /** Never rejects: undefined means the summary failed. */
  done: Promise<CompactionResult | undefined>;
  settled: boolean;
}

/**
 * pibot writes the compaction summary itself, for manual and automatic compaction alike.
 *
 * pi's own template is a coding checkpoint (goal, done list, file paths) and its summarizer never
 * sees who the bot is, so a long-lived chat bot lost what the owner talked about and kept a done
 * list that only grows. This asks for open promises, the owner's situation, topics, rooms and
 * memory candidates instead, with the bot's identity and memory as context.
 *
 * pi waits for this hook inside its agent loop, so a summary written here held up the owner's next
 * reply for as long as it took. At the threshold the summary is written in the background instead
 * and the compaction is cancelled: pi keeps going on the old context and, while that stays past the
 * threshold, asks again around each run and turn. Once the summary is done, the next ask hands it
 * over and pi stores it at once, between turns. That
 * works later too: a compaction keeps every entry from `firstKeptEntryId` on, and the transcript
 * only grows. It is waited for when there is no room left (past the threshold by half pi's
 * reserve; the other half stays for the reply), on a context overflow and on a manual compaction.
 *
 * Any failure returns undefined and pi summarizes with its own template; an abort is left to pi,
 * which checks the signal right after this hook.
 */
export function createCompactionSummaryExtension(deps: CompactionSummaryDeps): InlineExtension {
  return {
    name: "pibot-compaction-summary",
    hidden: true,
    factory: (pi) => {
      let background: Background | undefined;
      pi.on("session_before_compact", async (event, ctx) => {
        const complete = deps.complete();
        const model = ctx.model;
        if (complete === undefined || model === undefined) return undefined;
        const { preparation, branchEntries } = event;
        const base = getLatestCompactionEntry(branchEntries)?.id;
        const held = background;
        // Another compaction landed, or the kept entries left this branch: the summary no longer fits.
        if (held !== undefined && (held.base !== base || !branchEntries.some((entry) => entry.id === held.firstKeptEntryId))) {
          background = undefined;
        }
        const canDefer =
          event.reason === "threshold" &&
          preparation.tokensBefore < model.contextWindow - preparation.settings.reserveTokens / 2;

        if (background === undefined) {
          if (!canDefer) {
            const result = await summarize(deps, complete, model, preparation, event.signal);
            return result === undefined ? undefined : { compaction: result };
          }
          // Not this compaction's signal: a stop ends the turn, not the summary. The stall watchdog bounds it.
          const started: Background = {
            base,
            firstKeptEntryId: preparation.firstKeptEntryId,
            done: summarize(deps, complete, model, preparation, new AbortController().signal),
            settled: false,
          };
          void started.done.then(() => {
            started.settled = true;
          });
          background = started;
          return { cancel: true };
        }
        if (!background.settled && canDefer) return { cancel: true };

        // A stop gives up this wait only; the summary stays for the next ask.
        const { signal } = event;
        const pending = background;
        const result = await new Promise<CompactionResult | undefined>((resolve) => {
          if (signal.aborted) {
            resolve(undefined);
            return;
          }
          const stop = (): void => resolve(undefined);
          signal.addEventListener("abort", stop, { once: true });
          void pending.done.then((done) => {
            signal.removeEventListener("abort", stop);
            resolve(done);
          });
        });
        if (signal.aborted) return undefined;
        background = undefined;
        return result === undefined ? undefined : { compaction: { ...result, tokensBefore: preparation.tokensBefore } };
      });
    },
  };
}
