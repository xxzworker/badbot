import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { normalizeContext, type AssistantMessage, type Context, type ImageContent, type Model, type ToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  loadSkillsFromDir,
  type SessionContext,
  type SessionManager,
  type Skill,
  type ToolDefinition,
  SessionManager as SessionManagerClass,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  Attachment,
  BotActivity,
  BotId,
  ContextUsageView,
  PlanItem,
  ServerEvent,
} from "@pibot/protocol";
import { usageFromAssistantMessage, type AssistantUsage } from "./events.js";
import { createThinkingSummarizer } from "./thinking-status.js";
import { readLatestPlan } from "./history.js";
import { BUILTIN_SKILLS_DIR, promptSkills, readSkillSelection, skillSelectionFilter } from "./skills.js";
import { agentDir, sessionFilePath, sessionsDir } from "./paths.js";
import type { RunLogSink, RunTrigger } from "./run-log.js";
import { attachBotSession } from "./session-runtime.js";
import { INTERRUPTED_TOOL_RESULT_TEXT } from "./session-events.js";
import { CONTEXT_PRUNING_EXTENSION } from "./context-pruning.js";
import { createCompactionSummaryExtension, type CompactionContext } from "./compaction-summary.js";
import { createMemoryRefreshExtension, createVolatilePromptExtension, type MemoryPromptRefresh } from "./memory/prompt-extension.js";
import { createOpenWorkExtension } from "./open-work.js";
import { withStallWatchdog } from "./model-stall.js";
import { createRuntimeContextExtension } from "./runtime-context.js";
import { createSkillsRefreshExtension } from "./skills-refresh.js";
import { TOOL_SEARCH_PROMPT_SECTION, toolGuidelinesSection } from "./prompts.js";
import type { AttachmentPromptOptions } from "./uploads.js";
import {
  applyContextBudget,
  createModelRuntime,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  modelIdFromEnv,
  resolveModel,
  type CustomEndpoint,
  type ThinkingLevel,
} from "./models.js";

/** A note reaches the model on its next turn and never shows in the chat. */
export interface LeaveNoteOptions {
  /** custom session entry type; defaults to the ask note */
  customType?: string;
  /** images the model sees with the note */
  images?: ImageContent[];
}

/** Model-visible message in a pi session context, used when a general child inherits parent history. */
export type BotContextMessage = SessionContext["messages"][number];

/** Completed job results held for the end of a run, transferable across a session rebuild. */
export interface PendingJobBatch {
  readonly texts: readonly string[];
  readonly jobResultIds: readonly string[];
  resolve(): void;
  reject(error: unknown): void;
}

/**
 * The narrow seam between pibot and pi. Everything above this interface
 * (session pool, server) only knows these seven members, so tests can drive the
 * whole stack with a fake session that never touches the network.
 */
export interface BotSession {
  readonly botId: BotId;
  /** A turn (model stream or tool execution) is in progress. */
  readonly isRunning: boolean;
  /** A compaction summary is being waited for and holds the session lock; one written in the background does not. */
  readonly compacting: boolean;
  /** Job results are held for the end of the current run (or being handed off) and must not be dropped by idle eviction. */
  hasPendingJobResults?(): boolean;
  /** Detach pending job results so a session rebuild can hand them to the replacement instead of failing them. */
  takePendingJobBatch?(): PendingJobBatch | undefined;
  /** Deliver a job batch transferred from a replaced session. */
  deliverJobBatch?(batch: PendingJobBatch): Promise<void>;
  /**
   * Start a new turn. Resolves when the turn (and any follow-ups) settle.
   * `attachments` are the stored media the images came from; the user bubble shows them,
   * live and after a reload (pi itself keeps only a resized base64 copy for the model).
   */
  prompt(text: string, options?: { images?: ImageContent[]; attachments?: Attachment[]; roomId?: string; clientId?: string }): Promise<void>;
  /** Inject into the running turn at the next tool boundary. */
  steer(text: string, images?: ImageContent[], attachments?: Attachment[], clientId?: string): Promise<void>;
  /** An owner message has reached pi and waits for the running tools to return. */
  ownerWaiting?(): boolean;
  /** Run after the current turn. completedJobId requires a persisted consumption receipt before resolving. */
  followUp(text: string, images?: ImageContent[], attachments?: Attachment[], clientId?: string, completedJobId?: string): Promise<void>;
  /** Hot-apply a catalog model id (`deepseek-flash` or `deepseek/deepseek-flash`). */
  setModel(modelId: string): Promise<void>;
  /** Refresh a provider credential in the live pi runtime without rebuilding the session. */
  setProviderApiKey?(providerId: string, apiKey: string): Promise<void>;
  /** Revoke a provider credential in the live pi runtime without rebuilding the session. */
  removeProviderApiKey?(providerId: string): Promise<void>;
  /** Abort the running turn; resolves once the session is idle. */
  abort(): Promise<void>;
  /** Append a visible system notice without starting a turn. */
  notice?(text: string): Promise<void>;
  /** Persist a hidden note for the next turn without starting one (ask_bot priority=false, reactions). */
  leaveNote?(text: string, options?: LeaveNoteOptions): Promise<void>;
  /**
   * The transcript entry id of a message this session streamed. Live messages carry
   * an id made while streaming; history reads the id pi gave the entry when it was saved.
   */
  persistedMessageId?(messageId: string): string | undefined;
  /**
   * The owner message the current private run answers: its transcript id and the live id open
   * tabs know it by. Undefined for room turns, hidden wakes, job results and bot messages.
   */
  replyTarget?(): { messageId: string; liveId: string } | undefined;
  /** Summarise older context. When running, compacts at the next step boundary without aborting. Refused while compacting. */
  compact(): Promise<void>;
  getPlan(): PlanItem[];
  getActivity(): BotActivity | null;
  getContextUsage(): ContextUsageView | undefined;
  /** Snapshot of the parent's current model-visible messages (after compaction/pruning). */
  getContextMessages?(): readonly BotContextMessage[];
  /** Subscribe to protocol events produced by this session. */
  subscribe(listener: (event: ServerEvent) => void): () => void;
  /** Release the underlying pi session. Safe to call once per session. */
  dispose(): Promise<void>;
}

/** The persona is appended to the base prompt. */
export function buildSystemPrompt(base: string, persona: string): string {
  const personaText = persona.trim();
  return personaText === "" ? base : `${base}\n\n${personaText}`;
}

export const DEFAULT_SYSTEM_PROMPT = [
  "你是 BadBot，一个常驻的个人助理。",
  "用简体中文，像在聊天软件里发消息：自然、直接，不用套开场白；直接回答时先给结论。",
  "默认简短，但别把一件事切成好几条碎消息；内容复杂时一次讲完，该长就长。",
  "群聊时按群设定来：不要为了开口而先说一句，工具过程当草稿，不发到群里。",
  "不写文档：不用标题、加粗、表格；要列就每项一行，一般不超过五六项。用户要详细内容时再展开写。",
  "用户看不到工具输出和你读过的文件；不确定的事先查，查不到就说不知道，不要猜。",
].join("\n");

export interface PiBotSessionOptions {
  botId: BotId;
  /** Root of pibot's own state; sessions go to ${dataDir}/sessions/<botId>.jsonl. */
  dataDir: string;
  /** Working directory handed to pi. Defaults to ${dataDir}. */
  cwd?: string;
  /** How received files reach the model (inline text, copy into the workspace). */
  attachmentPrompt?: AttachmentPromptOptions;
  /** directory of SKILL.md skills to advertise; pi's own skill locations stay off */
  skillsDir?: string;
  /** Also advertise pibot's built-in skills (BUILTIN_SKILLS_DIR). */
  builtinSkills?: boolean;
  /** Drops skills the bot has not enabled; pi still loads and lists only the rest. */
  skillFilter?: (skill: { name: string; filePath: string }) => boolean;
  /** Model id `<provider>/<id>` or a bare DeepSeek id. Default: PIBOT_MODEL or deepseek-flash. */
  model?: string;
  systemPrompt?: string;
  /** Appended after the system prompt, stable sections first. */
  promptSections?: string[];
  /**
   * Sections that change between sessions (memory snapshot, room roster). pi keeps them in their own
   * `addendum` system-prompt section, so a change re-sends only this text instead of the whole prompt.
   */
  volatileSections?: string[];
  /**
   * Same sections, re-read after each compaction. Not every turn: with no mid-conversation system
   * messages, any prompt change costs the whole history its prompt cache.
   */
  getVolatileSections?: () => string[];
  /** Open jobs and asks, re-read each run and sent as a hidden message only when it changed. */
  getOpenWork?: () => string;
  /** Short capability/runtime note, re-read each run and sent as a hidden message only when changed. */
  getRuntimeContext?: () => string;
  /** Memory revision and bounded snapshot, refreshed as a hidden note without changing the system prompt. */
  getMemoryRefresh?: () => MemoryPromptRefresh;
  /** Who the bot is and what it already remembers, for the compaction summary. Re-read at each compaction. */
  getCompactionContext?: () => CompactionContext;
  /**
   * Auto-compaction budget in tokens. A chat bot's history only grows, and pi compacts near the model's
   * full window (1M for some models), so every turn would re-send it all. Default: DEFAULT_CONTEXT_BUDGET_TOKENS.
   */
  contextBudgetTokens?: number;
  /** pibot tools registered as pi customTools (coding tools stay off). */
  tools?: ToolDefinition[];
  thinkingLevel?: ThinkingLevel;
  /** Re-read at the safe start of each prompt, after any queued room turn finishes. */
  getThinkingLevel?: () => ThinkingLevel;
  /** Fired on each finished assistant message with pi-ai usage totals. */
  onUsage?: (usage: AssistantUsage) => void;
  /** pibot secrets — never read process.env in core. */
  getApiKey?: (providerId: string) => string | undefined;
  /** OpenAI-compatible custom slot (baseUrl + model id). */
  custom?: CustomEndpoint;
  /** Ordinary Bailian endpoint override for pi's built-in Qwen provider. */
  bailian?: CustomEndpoint;
  /** Override JSONL path (hidden per-room member sessions). Default: sessions/<botId>.jsonl */
  sessionFile?: string;
  /** One-shot model used when the primary provider fails before text is streamed. */
  fallbackModel?: string | null;
  /** Structured sink for run timing logs (the server passes Fastify's logger). */
  log?: RunLogSink;
  /** "chat" for the owner's conversation, "room" for a hidden room member session. */
  runTrigger?: RunTrigger;
  /** Rooms only; attached to every run log line. */
  roomId?: string;
}

/**
 * Give the tool calls a process exit left unanswered their result, before pi builds the context.
 * Only the tail of the transcript counts: the calls of the last assistant message that no later
 * result answered. An orphan further back already has a later user turn in front of it, where
 * pi's own provider layer answers it per request; writing there would break the call/result order.
 * Returns how many results were written.
 */
function repairInterruptedToolCalls(sessionManager: SessionManager): number {
  const messages = sessionManager.buildSessionContext().messages;
  const answered = new Set<string>();
  let index = messages.length - 1;
  while (index >= 0) {
    const message = messages[index];
    if (message === undefined || message.role !== "toolResult") break;
    answered.add(message.toolCallId);
    index -= 1;
  }
  const last = messages[index];
  if (last === undefined || last.role !== "assistant") return 0;
  // pi drops errored and aborted assistant messages from the context, tool calls included, so a
  // result written here would arrive with no call in front of it.
  if (last.stopReason === "error" || last.stopReason === "aborted") return 0;
  const interrupted = last.content.filter(
    (block): block is ToolCall => block.type === "toolCall" && !answered.has(block.id),
  );
  if (interrupted.length === 0) return 0;
  const timestamp = Date.now();
  for (const call of interrupted) {
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
      isError: true,
      timestamp,
    });
  }
  return interrupted.length;
}

/**
 * Adapt a pi AgentSession to BotSession.
 *
 * Session file: ${dataDir}/sessions/<botId>.jsonl (pi SessionManager.open, so a
 * restart reattaches to the same append-only tree).
 * pi's agent dir is kept inside the data dir, so nothing is written to ~/.pi.
 */
export async function createPiBotSession(options: PiBotSessionOptions): Promise<BotSession> {
  const { botId, dataDir } = options;
  const cwd = options.cwd ?? dataDir;
  const budget = options.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS;
  const resolveBudgeted = (modelId: string): Model<string> =>
    applyContextBudget(resolveModel(modelId, options.custom, options.bailian), budget);
  const model = resolveBudgeted(options.model ?? modelIdFromEnv());
  const sessionFile = options.sessionFile ?? sessionFilePath(dataDir, botId);
  const sessionDir = dirname(sessionFile);
  await mkdir(sessionDir, { recursive: true });
  await mkdir(sessionsDir(dataDir), { recursive: true });
  await mkdir(agentDir(dataDir), { recursive: true });

  // pi writes the header lazily; open() keeps an explicit path even when the file
  // does not exist yet, which is exactly what we want for a first-run bot.
  const thinkingLevel = options.thinkingLevel ?? "off";
  const sessionManager: SessionManager = SessionManagerClass.open(sessionFile, sessionDir, cwd);
  // pi stores the assistant message before running its tools, so a restart mid-tool leaves
  // calls without a result. Answer them here, once, instead of every later request.
  repairInterruptedToolCalls(sessionManager);
  const settingsManager = SettingsManager.create(cwd, agentDir(dataDir));
  let compactRequested = false;
  const readCompactionSettings = settingsManager.getCompactionSettings.bind(settingsManager);
  settingsManager.getCompactionSettings = (targetModel) => {
    const base = readCompactionSettings(targetModel);
    if (!compactRequested) return base;
    return { ...base, enabled: true, reserveTokens: Number.MAX_SAFE_INTEGER };
  };
  // pi 1.5 keeps eligible prompt caches warm while idle, paid per refresh. Preserve warming
  // during runs only for an always-on bot, unless its own pi settings choose another mode.
  if (settingsManager.getGlobalSettings().cacheWarming === undefined) settingsManager.setCacheWarmingMode("streaming");
  // Every pibot tool is declared from the first request on. Declaring one mid-conversation
  // changes the tool list, which sits before the history, so the provider's prompt cache misses
  // the whole transcript; a few KB of schema read from cache costs far less than that.
  // MCP tools still defer through pi's own tool_search.
  const customTools = options.tools ?? [];
  const activeTools = customTools.filter((tool) => tool.exposure !== "deferred");
  const promptParts = [
    options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
    ...(options.promptSections ?? []),
    ...(activeTools.length < customTools.length ? [TOOL_SEARCH_PROMPT_SECTION] : []),
    toolGuidelinesSection(activeTools),
  ];
  const systemPrompt = promptParts.filter((part) => part.trim() !== "").join("\n\n");
  const liveVolatile = (): string[] => {
    const source = options.getVolatileSections ?? ((): string[] => options.volatileSections ?? []);
    return source().filter((part) => part.trim() !== "");
  };
  const skillFilter = options.skillFilter;
  const skillsDir = options.skillsDir;
  const currentSkills = (): Skill[] => {
    const byName = new Map<string, Skill>();
    const dirs = [
      ...(skillsDir === undefined ? [] : [resolve(cwd, skillsDir)]),
      ...(options.builtinSkills === true ? [BUILTIN_SKILLS_DIR] : []),
    ];
    for (const dir of dirs) {
      for (const skill of loadSkillsFromDir({ dir, source: "pibot" }).skills) {
        if (!byName.has(skill.name)) byName.set(skill.name, skill);
      }
    }
    const filter = skillSelectionFilter(readSkillSelection(dataDir, botId), BUILTIN_SKILLS_DIR);
    const loaded = [...byName.values()];
    return promptSkills(filter === undefined ? loaded : loaded.filter(filter));
  };
  const volatile = liveVolatile();
  let summaryRequest: ((model: Model<string>, context: Context, signal: AbortSignal) => Promise<AssistantMessage>) | undefined;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDir(dataDir),
    settingsManager,
    systemPrompt,
    // Always an array: undefined would make pi look for APPEND_SYSTEM.md files in cwd.
    appendSystemPrompt: volatile.length > 0 ? [volatile.join("\n\n")] : [],
    // A pibot bot is not a coding agent: no repo context files, no user extensions.
    noExtensions: true,
    // tool_search registers inactive; it is only declared when a bot has deferred tools.
    extensionFactories: [
      CONTEXT_PRUNING_EXTENSION,
      createToolSearchExtension(),
      ...(options.getVolatileSections === undefined ? [] : [createVolatilePromptExtension(liveVolatile)]),
      ...(options.getMemoryRefresh === undefined ? [] : [createMemoryRefreshExtension(options.getMemoryRefresh)]),
      ...(options.getRuntimeContext === undefined ? [] : [createRuntimeContextExtension(options.getRuntimeContext)]),
      ...(options.getOpenWork === undefined ? [] : [createOpenWorkExtension(options.getOpenWork)]),
      ...(skillsDir === undefined ? [] : [createSkillsRefreshExtension(currentSkills)]),
      createCompactionSummaryExtension({
        complete: () => summaryRequest,
        ...(options.getCompactionContext === undefined ? {} : { context: options.getCompactionContext }),
      }),
    ],
    noSkills: true,
    // A skill that breaks the spec, or a bot that disabled it, stays out of every request.
    skillsOverride: (base) => ({
      skills: promptSkills(skillFilter === undefined ? base.skills : base.skills.filter((skill) => skillFilter(skill))),
      diagnostics: base.diagnostics,
    }),
    // User skills first: pi keeps the first skill of a name, so a user's own skill overrides the built-in one.
    additionalSkillPaths: [
      ...(options.skillsDir === undefined ? [] : [options.skillsDir]),
      ...(options.builtinSkills === true ? [BUILTIN_SKILLS_DIR] : []),
    ],
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  const modelRuntime = await createModelRuntime({
    ...(options.custom !== undefined ? { custom: options.custom } : {}),
    ...(options.bailian !== undefined ? { bailian: options.bailian } : {}),
    ...(options.getApiKey !== undefined ? { getApiKey: options.getApiKey } : {}),
  });
  const deferred = activeTools.length < customTools.length;
  const customNames = [
    ...activeTools.map((tool) => tool.name),
    ...(deferred ? ["tool_search"] : []),
  ];
  const { session } = await createAgentSession({
    cwd,
    agentDir: agentDir(dataDir),
    model,
    modelRuntime,
    thinkingLevel,
    sessionManager,
    settingsManager,
    resourceLoader,
    // Coding tools stay off; pibot tools are passed as customTools + an allowlist.
    noTools: "all",
    customTools,
    ...(customNames.length > 0 ? { tools: customNames } : {}),
  });

  // pi drains the steering queue one message per model call by default, so a burst sent while the
  // bot works reached it a turn at a time and was answered piecemeal. "all" hands over everything
  // queued at the next turn instead; pibot's own merge window (STEER_MERGE_MS) decides what counts
  // as one burst. The follow-up queue keeps pi's default, where each result keeps its own turn.
  session.setSteeringMode("all");
  session.agent.streamFunction = withStallWatchdog(session.agent.streamFunction);
  // pibot's compaction summary: reasoning off, no cache write, and the same stall watchdog, so a
  // silent provider cannot hold the session in "compacting" forever.
  const summaryStream = withStallWatchdog((model, context, streamOptions) =>
    session.modelRuntime.streamSimple(model, context, streamOptions),
  );
  summaryRequest = async (model, context, signal) =>
    (await summaryStream(model, normalizeContext(context), { signal, cacheRetention: "none" })).result();
  // When that summary fails, pi summarizes with the session's thinking level; a summary does not
  // need deep reasoning, and at "high" a manual compaction took minutes. Lower it for that call only.
  let thinkingBeforeCompaction: typeof session.agent.state.thinkingLevel | undefined;
  session.subscribe((event) => {
    if (event.type === "compaction_start") {
      thinkingBeforeCompaction = session.agent.state.thinkingLevel;
      // Set agent state directly: session.setThinkingLevel() appends a thinking_level_change transcript entry and emits events.
      session.agent.state.thinkingLevel = "off";
    } else if (event.type === "compaction_end" && thinkingBeforeCompaction !== undefined) {
      session.agent.state.thinkingLevel = thinkingBeforeCompaction;
      thinkingBeforeCompaction = undefined;
    }
  });
  const initialPlan = options.sessionFile === undefined ? readLatestPlan({ botId, dataDir }) : undefined;
  return attachBotSession({
    botId,
    session,
    model: options.model ?? modelIdFromEnv(),
    ...(options.fallbackModel !== undefined ? { fallbackModel: options.fallbackModel } : {}),
    ...(options.onUsage !== undefined ? { onUsage: options.onUsage } : {}),
    summarizeThinking: createThinkingSummarizer({
      completeSimple: (summaryModel, context, requestOptions) =>
        session.modelRuntime.completeSimple(summaryModel, context, requestOptions),
      model: () => session.model,
      onUsage: (message) => options.onUsage?.({ ...usageFromAssistantMessage(botId, message), turns: 0 }),
    }),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.runTrigger !== undefined ? { runTrigger: options.runTrigger } : {}),
    ...(options.getOpenWork !== undefined ? { hasOpenWork: () => options.getOpenWork?.() !== "" } : {}),
    ...(options.roomId !== undefined ? { roomId: options.roomId } : {}),
    ...(initialPlan !== undefined ? { initialPlan } : {}),
    ...(options.attachmentPrompt !== undefined ? { attachmentPrompt: options.attachmentPrompt } : {}),
    beforePrompt: () => session.setThinkingLevel(options.getThinkingLevel?.() ?? thinkingLevel),
    setCompactRequested: (requested: boolean) => {
      compactRequested = requested;
    },
    setModel: async (modelId: string) => {
      await session.setModel(resolveBudgeted(modelId));
      // pi clamps the level per model: a switch from a non-reasoning model would otherwise stay at "off".
      session.setThinkingLevel(options.getThinkingLevel?.() ?? thinkingLevel);
    },
    setProviderApiKey: async (providerId: string, apiKey: string) => {
      await modelRuntime.setRuntimeApiKey(providerId, apiKey);
    },
    removeProviderApiKey: async (providerId: string) => {
      await modelRuntime.removeRuntimeApiKey(providerId);
    },
  });
}
