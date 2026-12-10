import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { defineTool, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerEvent } from "@pibot/protocol";
import { createPiBotSession, type BotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { resolveChatModel } from "./models.js";
import { indexSessionFile } from "./memory/indexer.js";
import { createSearchTools } from "./memory/search-tool.js";
import { sessionFilePath } from "./paths.js";
import { COMPACTION_RECALL_REMINDER, PROGRESS_NUDGE_CUSTOM_TYPE, PROGRESS_NUDGE_TEXT } from "./session-events.js";
import { UNARMED_PROMISE_CUSTOM_TYPE, UNARMED_PROMISE_NOTE } from "./later-promise.js";
import { PLAN_REMINDER_CUSTOM_TYPE } from "./plan.js";
import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "./runtime-context.js";
import { askAnswerText } from "./tools/ask-user.js";
import {
  COMPACTION_REQUESTS_SECTION,
  COMPACTION_TO_MEMORY_SECTION,
  compactionRequest,
  type CompactionContext,
} from "./compaction-summary.js";
import { SessionBusyError } from "./session-busy.js";
import { textToolResult } from "./tools/result.js";
import { openDb } from "./store/db.js";
import { migrate } from "./store/migrations.js";
import { closeQuietly } from "./store/test-helpers.js";

/**
 * Context compaction end to end on the real pi session with the offline fake model.
 *
 * pi compacts once the context passes `contextWindow - reserveTokens`. pibot caps pi's window to
 * the budget, and `agent/settings.json` lowers pi's own reserve/keep-recent so a couple of turns
 * are enough. The fake provider reports usage as prompt chars / 4, so filler text decides when
 * the threshold is crossed. Compaction still runs pi's real cut point, summary call, projection
 * reload and `compaction_start/end` events; only the model itself is scripted.
 */

/** pi's summarization system prompt; identifies its fallback summary call. */
const PI_SUMMARY_MARKER = "context summarization assistant";
/** pibot's own summary system prompt. */
const PIBOT_SUMMARY_MARKER = "交接摘要";

/** What the scripted model writes as the compaction summary. */
const SUMMARY_TEXT = "摘要：用户先处理了第一件事，并决定下一步继续。";

const MARKER_ALPHA = "ALPHA-USER";
const MARKER_DELTA = "DELTA-USER";

/** Ends of a tool result longer than pi's 2000-character summary budget. */
const TOOL_START = "长输出起点";
const TOOL_END = "长输出终点";

/** A tool whose result cannot fit in a summary line, so truncation is observable. */
function createLongOutputTool(): ToolDefinition {
  return defineTool({
    name: "long_output",
    label: "长输出",
    description: "测试用工具：返回一段超过摘要预算的文本。",
    parameters: Type.Object({}),
    async execute() {
      return textToolResult(`${TOOL_START}${"数据".repeat(2_500)}${TOOL_END}`);
    },
  });
}

/**
 * Filler long enough that a second turn crosses the 3500-token threshold with room to spare. It also
 * passes the 3750 tokens up to which pibot keeps chatting while it writes the summary in the
 * background, so the default setup still compacts there and then.
 */
const FILLER = "补充".repeat(8000);

/**
 * A reserve wide enough that the second turn lands between the threshold (4000) and the point
 * where the summary must be waited for (6000): pibot writes it in the background.
 */
const ROOM_TO_WAIT = {
  contextBudgetTokens: 8_000,
  settings: { compaction: { reserveTokens: 4_000, keepRecentTokens: 200 } },
} as const;

/** The conversation part of a pibot summary request, as a summarizer that copies everything would write it. */
function conversationOf(request: string): string {
  const start = request.indexOf("<conversation>");
  const end = request.indexOf("</conversation>");
  return start === -1 || end === -1 ? "" : request.slice(start + "<conversation>".length, end).trim();
}

/** "MM-DD" of a day this many days back, as the summary prompt writes dates. */
function daysAgo(days: number): string {
  const date = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const dataDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
  for (const db of openDbs.splice(0).reverse()) closeQuietly(db);
});

interface ModelCall {
  /** Every message of the request as `role: text` lines. */
  text: string;
  /** The system message without its timestamp: a byte-stable prefix keeps the prompt cache. */
  system: string;
  /** Provider-visible thinking level; undefined means "off". */
  reasoning: string | undefined;
  summary: boolean;
  /** A summary written with pibot's prompt rather than pi's fallback one. */
  pibot: boolean;
}

function messageText(message: TranscriptContext["messages"][number]): string {
  const content = message.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : `[${block.type}]`))
    .join("\n");
}

function systemSignature(context: TranscriptContext): string {
  const first = context.messages[0];
  if (first === undefined || first.role !== "system") return "";
  const { timestamp: _ignored, ...rest } = first;
  return JSON.stringify(rest);
}

interface HarnessOptions {
  /** Held until `releaseSummary()`, so a test can act while the summary call is in flight. */
  holdSummary?: boolean;
  /** Reply to the summary call, given its request text; a failed summary scripts a broken compaction. */
  summaryReply?: (request: string) => AssistantMessage;
  /** Extra pi settings (retry, ...). */
  settings?: Record<string, unknown>;
  /** Defaults to 4000 so auto-compaction fires; a big window keeps it out of the way. */
  contextBudgetTokens?: number;
  /** pibot tools handed to the session. */
  tools?: ToolDefinition[];
  /** Reply to the first model call, e.g. to script a tool turn. */
  firstReply?: () => AssistantMessage;
  /** Optional reply override keyed by 1-based non-summary model call count. */
  replyFor?: (callNumber: number) => AssistantMessage | undefined;
  compactionContext?: CompactionContext;
}

interface Harness {
  session: BotSession;
  dataDir: string;
  events: ServerEvent[];
  calls: ModelCall[];
  /** Resolves once a summary call has started. */
  summaryStarted: Promise<void>;
  releaseSummary: () => void;
  compactionAttempts: () => number;
  /** Model calls after the first compaction attempt, oldest first. */
  callsAfterFirstSummary: () => ModelCall[];
  compacted: () => ServerEvent[];
  lastReplyCalls: () => ModelCall[];
}

async function setup(options: HarnessOptions = {}): Promise<Harness> {
  registerFakeProvider();
  // pi clamps thinking to "off" unless the model declares reasoning. The fake model is the only
  // keyless route through pi's real summary path, so let it carry a thinking level.
  resolveChatModel("fake/echo").reasoning = true;
  const dataDir = mkdtempSync(join(tmpdir(), "pibot-compaction-"));
  dataDirs.push(dataDir);
  mkdirSync(join(dataDir, "agent"), { recursive: true });
  writeFileSync(
    join(dataDir, "agent", "settings.json"),
    JSON.stringify({
      // Keep pi's reserve/keep-recent small enough for a short transcript.
      compaction: { reserveTokens: 500, keepRecentTokens: 200 },
      ...(options.settings ?? {}),
    }),
  );

  const calls: ModelCall[] = [];
  let summaryEntered: () => void = () => undefined;
  const summaryStarted = new Promise<void>((resolve) => {
    summaryEntered = resolve;
  });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const factory: FauxResponseFactory = async (context, streamOptions) => {
    const text = context.messages.map((message) => `${message.role}: ${messageText(message)}`).join("\n");
    const system = systemSignature(context);
    const pibot = system.includes(PIBOT_SUMMARY_MARKER);
    const summary = pibot || system.includes(PI_SUMMARY_MARKER);
    calls.push({ text, system, reasoning: streamOptions?.reasoning, summary, pibot });
    if (!summary) {
      const replies = calls.filter((call) => !call.summary).length;
      const custom = options.replyFor?.(replies);
      if (custom !== undefined) return custom;
      if (replies === 1 && options.firstReply !== undefined) return options.firstReply();
      return fauxAssistantMessage(`助手回执 ${replies}：收到`);
    }
    summaryEntered();
    if (options.holdSummary === true) await gate;
    return options.summaryReply?.(text) ?? fauxAssistantMessage(SUMMARY_TEXT);
  };
  setFakeProviderResponses(Array.from({ length: 200 }, () => factory));

  const events: ServerEvent[] = [];
  const session = await createPiBotSession({
    botId: "main",
    dataDir,
    model: "fake/echo",
    contextBudgetTokens: options.contextBudgetTokens ?? 4000,
    thinkingLevel: "high",
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.compactionContext === undefined ? {} : { getCompactionContext: () => options.compactionContext ?? {} }),
  });
  session.subscribe((event) => events.push(event));

  return {
    session,
    dataDir,
    events,
    calls,
    summaryStarted,
    releaseSummary: () => release(),
    compactionAttempts: () => calls.filter((call) => call.summary).length,
    callsAfterFirstSummary: () => {
      const first = calls.findIndex((call) => call.summary);
      return first === -1 ? [] : calls.slice(first + 1);
    },
    compacted: () => events.filter((event) => event.type === "context.compacted"),
    lastReplyCalls: () => calls.filter((call) => !call.summary),
  };
}

/**
 * Turn 1 is small, turn 2 crosses the threshold on its own, so exactly one auto compaction runs
 * after turn 2 and turn 3 arrives with a small post-compaction context.
 */
async function compactOnce(harness: Harness): Promise<void> {
  await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
  await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
  await harness.session.prompt(`第三轮 ${MARKER_DELTA} 你还在吗`);
}

describe("context compaction", () => {
  it("auto-compacts once, then sends summary, reminder and the same system prompt", async () => {
    const harness = await setup();
    await compactOnce(harness);

    const compacted = harness.compacted();
    expect(compacted).toHaveLength(1);
    const event = compacted[0];
    if (event?.type !== "context.compacted") throw new Error("missing context.compacted");
    expect(event.auto).toBe(true);
    expect(event.dividerId).toMatch(/^compacted-.+/);
    const { tokensBefore, tokensAfter } = event;
    if (tokensBefore === undefined || tokensAfter === undefined) throw new Error("missing token counts");
    expect(tokensBefore).toBeGreaterThan(0);
    expect(tokensAfter).toBeLessThan(tokensBefore);

    const after = harness.callsAfterFirstSummary();
    expect(after.length).toBeGreaterThan(0);
    for (const call of after) {
      expect(call.text).toContain(SUMMARY_TEXT);
      expect(call.text).toContain(COMPACTION_RECALL_REMINDER);
    }
    // The dropped history is gone from the model context, the live turn is not, and the hidden
    // reminder is injected once.
    const last = after.at(-1);
    if (last === undefined) throw new Error("no call after compaction");
    expect(last.text).not.toContain(MARKER_ALPHA);
    expect(last.text).not.toContain("第一轮");
    expect(last.text).toContain(MARKER_DELTA);
    expect(last.text.split(COMPACTION_RECALL_REMINDER)).toHaveLength(2);
    // pibot writes the summary itself, once, with its own format and the dropped turns.
    const summaryCalls = harness.calls.filter((call) => call.summary);
    expect(summaryCalls.map((call) => call.pibot)).toEqual([true]);
    expect(summaryCalls[0]?.text).toContain("## 还欠着的");
    expect(summaryCalls[0]?.text).toContain(`## ${COMPACTION_REQUESTS_SECTION}`);
    expect(summaryCalls[0]?.text).toContain(MARKER_ALPHA);
    // Without memory there is nothing to save to, so no memory section is asked for.
    expect(summaryCalls[0]?.text).not.toContain(`## ${COMPACTION_TO_MEMORY_SECTION}`);
    // Thinking is off for the summary call; the turns keep theirs.
    expect(harness.calls.find((call) => call.summary)?.reasoning).toBeUndefined();
    expect(harness.lastReplyCalls().map((call) => call.reasoning)).toEqual(
      harness.lastReplyCalls().map(() => "high"),
    );
    // Same system prompt bytes before and after compaction, so the prompt cache survives.
    expect(new Set(harness.lastReplyCalls().map((call) => call.system)).size).toBe(1);

    await harness.session.dispose();
  }, 60_000);

  it("keeps input sent during compaction and answers it right after, once and in order", async () => {
    const harness = await setup({ holdSummary: true });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    const turn = harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.summaryStarted;
    expect(harness.session.compacting).toBe(true);

    let steerDone = false;
    const steered = harness.session.steer("插话 STEER-TEXT").then(() => {
      steerDone = true;
    });
    // Longer than the steer merge window, so the interjection is already waiting on the lock.
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    let promptDone = false;
    const interjected = harness.session.prompt("新消息 PROMPT-TEXT").then(() => {
      promptDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(steerDone).toBe(false);
    expect(promptDone).toBe(false);
    expect(harness.calls.some((call) => call.text.includes("STEER-TEXT") || call.text.includes("PROMPT-TEXT"))).toBe(false);

    harness.releaseSummary();
    await turn;
    await steered;
    await interjected;

    expect(harness.compacted()).toHaveLength(1);
    const after = harness.callsAfterFirstSummary();
    // The call that first carries the text is the one it arrived with; later calls only know it
    // as history.
    const steerCall = after.find((call) => call.text.includes("STEER-TEXT"));
    const promptCall = after.find((call) => call.text.includes("PROMPT-TEXT"));
    if (steerCall === undefined || promptCall === undefined) throw new Error("input never reached the model");
    expect(after.indexOf(steerCall)).toBeLessThan(after.indexOf(promptCall));
    expect(steerCall.text.split("STEER-TEXT")).toHaveLength(2);
    expect(promptCall.text.split("PROMPT-TEXT")).toHaveLength(2);
    // Both arrive with the post-compaction context, not in some later turn.
    expect(steerCall.text).toContain(SUMMARY_TEXT);
    expect(steerCall.text).toContain(COMPACTION_RECALL_REMINDER);
    expect(steerCall.text).not.toContain(MARKER_ALPHA);

    await harness.session.dispose();
  }, 60_000);

  it("answers new input on the old context while the summary is written, then swaps the summary in", async () => {
    const harness = await setup({ holdSummary: true, ...ROOM_TO_WAIT });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.summaryStarted;
    expect(harness.session.compacting).toBe(false);

    // Answered while the summary is still held: nothing waits for it.
    await harness.session.prompt(`第三轮 ${MARKER_DELTA} 你还在吗`);
    const during = harness.lastReplyCalls().at(-1);
    expect(during?.text).toContain(MARKER_ALPHA);
    expect(during?.text).toContain(MARKER_DELTA);
    expect(during?.text).not.toContain(SUMMARY_TEXT);
    expect(harness.compacted()).toHaveLength(0);

    // pi asks again once a turn leaves the context past the threshold, and gets the finished summary.
    harness.releaseSummary();
    await harness.session.prompt(`第四轮 GAMMA-USER ${FILLER}`);
    expect(harness.compacted()).toHaveLength(1);
    const event = harness.compacted()[0];
    if (event?.type !== "context.compacted") throw new Error("missing context.compacted");
    expect(event.auto).toBe(true);

    await harness.session.prompt("第五轮 还记得吗");
    const after = harness.lastReplyCalls().at(-1);
    if (after === undefined) throw new Error("no reply call");
    expect(after.text).toContain(SUMMARY_TEXT);
    expect(after.text).toContain(COMPACTION_RECALL_REMINDER);
    expect(after.text).not.toContain(MARKER_ALPHA);
    // Turn 3 came after the summary was asked for, so it stays word for word instead.
    expect(after.text).toContain(MARKER_DELTA);
    const summaryCall = harness.calls.find((call) => call.summary);
    expect(summaryCall?.pibot).toBe(true);
    expect(summaryCall?.text).toContain(MARKER_ALPHA);
    expect(summaryCall?.text).not.toContain(MARKER_DELTA);
    // Every compaction here ended at once, so "正在压缩" never showed.
    expect(
      harness.events.some((item) => item.type === "bot.activity" && item.activity?.kind === "compacting"),
    ).toBe(false);

    await harness.session.dispose();
  }, 60_000);

  it("waits for the summary being written when the owner compacts by hand, instead of writing another", async () => {
    const harness = await setup({ holdSummary: true, ...ROOM_TO_WAIT });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.summaryStarted;

    const manual = harness.session.compact();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(harness.session.compacting).toBe(true);
    harness.releaseSummary();
    await manual;

    expect(harness.session.compacting).toBe(false);
    expect(harness.compactionAttempts()).toBe(1);
    expect(harness.compacted()).toHaveLength(1);
    const event = harness.compacted()[0];
    if (event?.type !== "context.compacted") throw new Error("missing context.compacted");
    expect(event.auto).toBe(false);

    await harness.session.prompt(`第三轮 ${MARKER_DELTA} 你还在吗`);
    const reply = harness.lastReplyCalls().at(-1);
    expect(reply?.text).toContain(SUMMARY_TEXT);
    expect(reply?.text).not.toContain(MARKER_ALPHA);

    await harness.session.dispose();
  }, 60_000);

  it("falls back to pi's own summary when the background summary fails", async () => {
    let attempts = 0;
    const harness = await setup({
      contextBudgetTokens: ROOM_TO_WAIT.contextBudgetTokens,
      settings: { ...ROOM_TO_WAIT.settings, retry: { enabled: false } },
      summaryReply: () =>
        attempts++ === 0
          ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "摘要失败" })
          : fauxAssistantMessage(SUMMARY_TEXT),
    });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    // The failed summary is handed over at the next ask, at the latest after this long turn.
    await harness.session.prompt(`第三轮 GAMMA-USER ${FILLER}`);

    expect(harness.calls.filter((call) => call.summary).slice(0, 2).map((call) => call.pibot)).toEqual([true, false]);
    expect(harness.compacted().length).toBeGreaterThan(0);
    await harness.session.prompt(`第四轮 ${MARKER_DELTA} 你还在吗`);
    const reply = harness.lastReplyCalls().at(-1);
    expect(reply?.text).toContain(SUMMARY_TEXT);
    expect(reply?.text).not.toContain(MARKER_ALPHA);

    await harness.session.dispose();
  }, 60_000);

  it("does nothing when the summary call fails, and keeps the session usable", async () => {
    const harness = await setup({
      summaryReply: () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "摘要失败" }),
      settings: { retry: { enabled: false } },
    });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);

    expect(harness.compactionAttempts()).toBeGreaterThan(0);
    expect(harness.compacted()).toHaveLength(0);
    expect(harness.session.compacting).toBe(false);

    // The session keeps running on the uncompacted transcript.
    await harness.session.prompt(`第三轮 ${MARKER_DELTA} 你还在吗`);
    const reply = harness.lastReplyCalls().at(-1);
    if (reply === undefined) throw new Error("no reply call");
    expect(reply.text).toContain(MARKER_ALPHA);
    expect(reply.text).toContain(MARKER_DELTA);
    expect(reply.text).not.toContain(COMPACTION_RECALL_REMINDER);
    expect(reply.text).not.toContain(SUMMARY_TEXT);
    expect(harness.compacted()).toHaveLength(0);

    await harness.session.dispose();
  }, 60_000);

  it("discards an aborted compaction and sends no reminder for it", async () => {
    const abortedSummary = "摘要：这次摘要被中止了，不该进上下文。";
    let attempts = 0;
    const harness = await setup({
      holdSummary: true,
      summaryReply: () => fauxAssistantMessage(attempts++ === 0 ? abortedSummary : SUMMARY_TEXT),
    });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    const turn = harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.summaryStarted;
    expect(harness.session.compacting).toBe(true);

    const aborting = harness.session.abort();
    harness.releaseSummary();
    await aborting;
    await turn.catch(() => undefined);

    expect(harness.session.compacting).toBe(false);
    expect(harness.compacted()).toHaveLength(0);
    expect(harness.calls.some((call) => call.text.includes(abortedSummary))).toBe(false);

    // The next turn compacts again on its own, and only that summary reaches the model.
    await harness.session.prompt(`第三轮 ${MARKER_DELTA} 你还在吗`);
    expect(harness.compacted()).toHaveLength(1);
    const reply = harness.lastReplyCalls().at(-1);
    if (reply === undefined) throw new Error("no reply call");
    expect(reply.text).toContain(SUMMARY_TEXT);
    expect(reply.text).not.toContain(abortedSummary);
    expect(reply.text).toContain(MARKER_DELTA);
    expect(reply.text.split(COMPACTION_RECALL_REMINDER)).toHaveLength(2);

    await harness.session.dispose();
  }, 60_000);

  it("refuses a manual compaction while a compaction is already running", async () => {
    const harness = await setup({ holdSummary: true });
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这个标记在压缩后就不该在上下文里了`);
    const turn = harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.summaryStarted;

    await expect(harness.session.compact()).rejects.toBeInstanceOf(SessionBusyError);
    harness.releaseSummary();
    await turn;
    expect(harness.compacted()).toHaveLength(1);
    expect(harness.session.compacting).toBe(false);

    // Two manual compactions in a row: the second is refused while the first is in flight.
    const roomy = await setup({ holdSummary: true, contextBudgetTokens: 200_000 });
    await roomy.session.prompt(`很早的一轮 ${MARKER_ALPHA}`);
    await roomy.session.prompt(`很长的历史 ${FILLER}`);
    const first = roomy.session.compact();
    await roomy.summaryStarted;
    await expect(roomy.session.compact()).rejects.toBeInstanceOf(SessionBusyError);
    roomy.releaseSummary();
    await first;
    expect(roomy.session.compacting).toBe(false);
    expect(roomy.compacted()).toHaveLength(1);
    const event = roomy.compacted()[0];
    if (event?.type !== "context.compacted") throw new Error("missing context.compacted");
    expect(event.auto).toBe(false);

    await harness.session.dispose();
    await roomy.session.dispose();
  }, 60_000);

  it("writes a manual compaction with the same pibot summary, given who the bot is and what it remembers", async () => {
    const harness = await setup({
      contextBudgetTokens: 200_000,
      compactionContext: { identity: "小记，负责记账 PERSONA-MARK", memory: "- （你说的）[偏好] 早上别打扰 MEMORY-MARK" },
    });
    await harness.session.prompt(`很早的一轮 ${MARKER_ALPHA}`);
    await harness.session.prompt(`很长的历史 ${FILLER}`);
    await harness.session.compact();

    const summaryCalls = harness.calls.filter((call) => call.summary);
    expect(summaryCalls.map((call) => call.pibot)).toEqual([true]);
    const text = summaryCalls[0]?.text ?? "";
    expect(text).toContain("PERSONA-MARK");
    expect(text).toContain("MEMORY-MARK");
    expect(text).toContain(`## ${COMPACTION_TO_MEMORY_SECTION}`);
    expect(harness.compacted()).toHaveLength(1);

    await harness.session.dispose();
  }, 60_000);

  it("falls back to pi's own summary when pibot's summary call fails", async () => {
    let attempts = 0;
    const harness = await setup({
      summaryReply: () =>
        attempts++ === 0
          ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "摘要失败" })
          : fauxAssistantMessage(SUMMARY_TEXT),
      settings: { retry: { enabled: false } },
    });
    await compactOnce(harness);

    expect(harness.calls.filter((call) => call.summary).map((call) => call.pibot)).toEqual([true, false]);
    expect(harness.compacted()).toHaveLength(1);
    const reply = harness.lastReplyCalls().at(-1);
    if (reply === undefined) throw new Error("no reply call");
    expect(reply.text).toContain(SUMMARY_TEXT);
    expect(reply.text).not.toContain(MARKER_ALPHA);

    await harness.session.dispose();
  }, 60_000);

  it("falls back to pi's own summary when pibot's summary hit the output cap", async () => {
    const truncated = "## 还欠着的\n- 答应用户的事写到一半";
    let attempts = 0;
    const harness = await setup({
      summaryReply: () =>
        attempts++ === 0 ? fauxAssistantMessage(truncated, { stopReason: "length" }) : fauxAssistantMessage(SUMMARY_TEXT),
      settings: { retry: { enabled: false } },
    });
    await compactOnce(harness);

    expect(harness.calls.filter((call) => call.summary).map((call) => call.pibot)).toEqual([true, false]);
    expect(harness.compacted()).toHaveLength(1);
    const reply = harness.lastReplyCalls().at(-1);
    if (reply === undefined) throw new Error("no reply call");
    expect(reply.text).toContain(SUMMARY_TEXT);
    expect(reply.text).not.toContain(truncated);

    await harness.session.dispose();
  }, 60_000);

  it("keeps passwords, API keys and node uuids out of the summary, leaving a clue where they were", async () => {
    const password = "Hu7kd92xQ";
    const apiKey = "sk-test1234567890abcdefXYZ";
    const nodeUuid = "c9ff60f5-82e1-4753-bbfa-bad2cc8f5f2a";
    const taskId = "87a6c778-a783-4a4c-86c2-e157f6ae43c1";
    const harness = await setup({
      // The worst summarizer: it copies the conversation as it reads it.
      summaryReply: (request) => fauxAssistantMessage(`## 还欠着的\n${conversationOf(request)}`),
    });
    await harness.session.prompt(
      `x-ui 面板密码是 ${password}，DeepSeek 的 key 是 ${apiKey}，节点 uuid ${nodeUuid}，后台任务 ${taskId} 还在跑 ${MARKER_ALPHA}`,
    );
    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.session.prompt(`第三轮 ${MARKER_DELTA} 你还在吗`);

    expect(harness.compacted()).toHaveLength(1);
    const request = harness.calls.find((call) => call.pibot)?.text ?? "";
    const reply = harness.lastReplyCalls().at(-1)?.text ?? "";
    expect(request).toContain(MARKER_ALPHA);
    expect(reply).toContain(MARKER_ALPHA);
    for (const text of [request, reply]) {
      expect(text).not.toContain(password);
      expect(text).not.toContain(apiKey);
      expect(text).not.toContain(nodeUuid);
      expect(text).toContain("〔密码，原文略〕");
      expect(text).toContain("〔API key，原文略〕");
      expect(text).toContain("〔uuid，原文略〕");
      expect(text).toContain(taskId);
    }
    expect(request).toContain("都不写值，只写在哪里、什么时候给过");

    await harness.session.dispose();
  }, 60_000);

  it("leaves the bot's own nudges out of the summary input, and keeps ask answers and bot notes", async () => {
    const harness = await setup();
    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}`);
    const leaveNote = harness.session.leaveNote;
    if (leaveNote === undefined) throw new Error("session cannot leave notes");
    const nudges = [
      { text: PROGRESS_NUDGE_TEXT, customType: PROGRESS_NUDGE_CUSTOM_TYPE },
      { text: "[状态，不是用户消息] 计划里「PLAN-NUDGE」还标着进行中。", customType: PLAN_REMINDER_CUSTOM_TYPE },
      { text: UNARMED_PROMISE_NOTE, customType: UNARMED_PROMISE_CUSTOM_TYPE },
      { text: "已开启：联网、记忆 CAPS-NUDGE", customType: RUNTIME_CONTEXT_CUSTOM_TYPE },
    ];
    for (const nudge of nudges) await leaveNote(nudge.text, { customType: nudge.customType });
    // An ask_bot note keeps the default custom type; an ask_user answer arrives as the next user message.
    await leaveNote("[来自 小研 的消息] 资料已经发到群里了 BOT-NOTE-MARK");
    await harness.session.followUp(askAnswerText("今晚要不要部署", "今晚部署 ASK-ANSWER-MARK"));
    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    await harness.session.prompt(`第三轮 ${FILLER}`);
    await harness.session.prompt(`第四轮 ${FILLER}`);

    const requests = harness.calls.filter((call) => call.pibot).map((call) => call.text);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    const [first, ...later] = requests;
    expect(first).toContain("ASK-ANSWER-MARK");
    expect(first).toContain("BOT-NOTE-MARK");
    for (const request of requests) {
      for (const nudge of nudges) expect(request).not.toContain(nudge.text);
    }
    // The reminder pibot adds after the first compaction is part of what the next one summarizes.
    for (const request of later) expect(request).not.toContain(COMPACTION_RECALL_REMINDER);

    await harness.session.dispose();
  }, 60_000);

  it("drops an empty 「群里」 and owner questions first asked more than a week ago", async () => {
    const harness = await setup({
      summaryReply: () =>
        fauxAssistantMessage(
          [
            "## 还欠着的",
            "- 后台任务 RUNNING-JOB 在跑，跑完核对产物",
            `- 仍未回：STALE-QUESTION 那次登录是不是本人（首次 ${daysAgo(10)}）；FRESH-QUESTION 要不要关端口（首次 ${daysAgo(1)}）`,
            "",
            "## 群里",
            "无群聊，全程私聊。",
            "",
            "## 聊过的事",
            "- 聊过 TOPIC-MARK",
          ].join("\n"),
        ),
    });
    await compactOnce(harness);

    const reply = harness.lastReplyCalls().at(-1)?.text ?? "";
    expect(reply).toContain("RUNNING-JOB");
    expect(reply).toContain("FRESH-QUESTION");
    expect(reply).toContain("TOPIC-MARK");
    expect(reply).not.toContain("STALE-QUESTION");
    expect(reply).not.toContain("## 群里");

    await harness.session.dispose();
  }, 60_000);

  it("cuts long tool results to pi's summary budget, and only in the summary", async () => {
    const harness = await setup({
      tools: [createLongOutputTool()],
      firstReply: () =>
        fauxAssistantMessage([fauxToolCall("long_output", {})], { stopReason: "toolUse" }),
    });
    await harness.session.prompt("读一段很长的输出");
    // The live context keeps the whole result; pi summarizes a window of it.
    const toolTurn = harness.lastReplyCalls().at(-1);
    if (toolTurn === undefined) throw new Error("no call after the tool");
    expect(toolTurn.text).toContain(TOOL_START);
    expect(toolTurn.text).toContain(TOOL_END);

    await harness.session.prompt(`第二轮 BETA-USER ${FILLER}`);
    expect(harness.compacted()).toHaveLength(1);
    const summary = harness.calls.find((call) => call.summary);
    if (summary === undefined) throw new Error("no summary call");
    expect(summary.text).toContain(TOOL_START);
    expect(summary.text).not.toContain(TOOL_END);
    expect(summary.text).toContain("more characters truncated");

    await harness.session.dispose();
  }, 60_000);

  it("still finds pre-compaction user and assistant text with session_search", async () => {
    const harness = await setup();
    await compactOnce(harness);
    const reply = harness.lastReplyCalls().at(-1);
    if (reply === undefined) throw new Error("no reply call");
    expect(reply.text).not.toContain(MARKER_ALPHA);

    const db = openDb(":memory:");
    openDbs.push(db);
    migrate(db);
    indexSessionFile(db, sessionFilePath(harness.dataDir, "main"), "main", false);
    const [tool] = createSearchTools({ store: db, botId: "main" });
    if (tool === undefined) throw new Error("missing session_search");
    const ctx = {} as ExtensionToolContext;
    const search = async (query: string): Promise<string> => {
      const result = await tool.execute("t1", { query }, undefined, undefined, ctx);
      return result.content.map((block) => ("text" in block ? block.text : "")).join("");
    };

    expect(await search(MARKER_ALPHA)).toContain(MARKER_ALPHA);
    expect(await search("助手回执 1")).toContain("助手回执 1");

    await harness.session.dispose();
  }, 60_000);

  it("compacts at the next step boundary without aborting when requested during a long tool call", async () => {
    let toolStarted: () => void = () => undefined;
    const waitToolStart = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let releaseTool: () => void = () => undefined;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const slowTool = defineTool({
      name: "slow_tool",
      label: "慢工具",
      description: "等待外部信号再返回",
      parameters: Type.Object({}),
      async execute() {
        toolStarted();
        await toolGate;
        return textToolResult("SLOW-TOOL-RESULT");
      },
    });
    const harness = await setup({
      contextBudgetTokens: 200_000,
      holdSummary: true,
      tools: [slowTool],
      replyFor: (callNumber) => {
        if (callNumber === 3) {
          return fauxAssistantMessage([fauxToolCall("slow_tool", {})], { stopReason: "toolUse" });
        }
        return undefined;
      },
    });

    await harness.session.prompt(`第一轮 ${MARKER_ALPHA}，这轮较早会被摘要掉`);
    await harness.session.prompt(`第二轮 铺垫一下 ${FILLER}`);

    // Start a turn that enters slow_tool and waits inside execute().
    const runningTurn = harness.session.prompt("第三轮 请调用慢工具并汇报");
    await waitToolStart;
    expect(harness.session.isRunning).toBe(true);
    expect(harness.compacted()).toHaveLength(0);

    // Owner clicks compact while slow_tool is still running: must not abort the turn or start compacting yet.
    const busyCompact = harness.session.compact();
    let compactResolved = false;
    void busyCompact.then(() => {
      compactResolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(compactResolved).toBe(false);
    expect(harness.session.compacting).toBe(false);
    expect(harness.compactionAttempts()).toBe(0);

    // Finish slow_tool: pi compacts at the boundary before the next model call, then resumes the same turn.
    releaseTool();
    await harness.summaryStarted;
    expect(harness.session.compacting).toBe(true);
    expect(harness.compactionAttempts()).toBe(1);

    harness.releaseSummary();
    await busyCompact;
    await runningTurn;

    expect(harness.session.compacting).toBe(false);
    expect(harness.compacted()).toHaveLength(1);
    const compactedEvent = harness.compacted()[0];
    if (compactedEvent?.type !== "context.compacted") throw new Error("missing context.compacted");
    expect(compactedEvent.auto).toBe(false);

    // The same turn continued after compaction with the summary and slow_tool's result, without MARKER_ALPHA.
    const afterSummary = harness.callsAfterFirstSummary();
    expect(afterSummary.length).toBeGreaterThanOrEqual(1);
    const continuedCall = afterSummary[0]!;
    expect(continuedCall.text).toContain(SUMMARY_TEXT);
    expect(continuedCall.text).toContain("SLOW-TOOL-RESULT");
    expect(continuedCall.text).not.toContain(MARKER_ALPHA);

    // Temporary threshold override was restored, so the next turn does not compact again.
    await harness.session.prompt("第四轮 验证阈值已恢复");
    expect(harness.compacted()).toHaveLength(1);
    expect(harness.compactionAttempts()).toBe(1);

    await harness.session.dispose();
  }, 60_000);
});

describe("compactionRequest", () => {
  const request = (): string =>
    compactionRequest({
      conversation: "[User]: 预算 120",
      splitTurn: false,
      context: {},
      now: new Date(2026, 10, 20, 9, 30).getTime(),
    });

  it("asks for secrets by where and when they were given, never their values, and keeps task ids", () => {
    const text = request();
    expect(text).toContain("密码、令牌、API key、私钥、订阅链接、当凭据用的 uuid");
    expect(text).toContain("都不写值，只写在哪里、什么时候给过");
    expect(text).toContain("任务 id 不算密钥，照抄");
  });

  it("dates owner questions, merges the unanswered ones and retires them after a week, leaving ongoing work alone", () => {
    const text = request();
    expect(text).toContain("今天是 2026-11-20");
    expect(text).toContain("每条末尾都标「（首次 MM-DD）」：上一份摘要里标过的照抄原日期，没标过的标今天");
    expect(text).toContain("做完的、作废的、用户已经回应的删掉");
    expect(text).toContain("合成一行「仍未回：");
    expect(text).toContain("首次日期离今天超过 7 天的删掉");
    expect(text).toContain("答应了正在做的事、在跑的后台任务不算在等回复");
  });

  it("leaves out an empty 「群里」 instead of writing 无", () => {
    const text = request();
    expect(text).toContain("没有群聊的事就不写这一节");
    expect(text).toContain("「群里」没有内容就整节省掉");
    expect(text).not.toContain("没有内容的节写「无」");
  });

  it("keeps only standing requests: a one-off instruction stays out of 「用户的要求和更正」", () => {
    const text = request();
    const section = text.slice(text.indexOf(`## ${COMPACTION_REQUESTS_SECTION}`), text.indexOf("## 用户近况"));
    expect(section).toContain("之后还要一直照着做的长期要求");
    expect(section).toContain("一次性指令");
    expect(section).toContain("「先压缩上下文」");
  });

  it("asks to keep the owner's standing requests and corrections word for word, exempt from cutting", () => {
    const text = compactionRequest({
      conversation: "[User]: 预算 120\n[User]: 改成 135 吧",
      previousSummary: "## 用户的要求和更正\n- 「这次别动数据库」",
      splitTurn: false,
      context: {},
    });
    const format = text.slice(text.indexOf("按下面的格式写"));
    const section = format.slice(format.indexOf(`## ${COMPACTION_REQUESTS_SECTION}`));
    expect(section).toContain("原话照抄");
    expect(section).toContain("「原来的 → 现在的」");
    expect(section).toContain("被用户推翻");
    expect(section).toContain("不抄整段对话");
    // Placed right after open promises, before the paraphrased situation.
    expect(format.indexOf("## 还欠着的")).toBeLessThan(format.indexOf(`## ${COMPACTION_REQUESTS_SECTION}`));
    expect(format.indexOf(`## ${COMPACTION_REQUESTS_SECTION}`)).toBeLessThan(format.indexOf("## 用户近况"));
    expect(format).toMatch(new RegExp(`越短越好.*「${COMPACTION_REQUESTS_SECTION}」一节例外`));
  });
});
