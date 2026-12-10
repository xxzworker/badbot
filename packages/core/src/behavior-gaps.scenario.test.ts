/**
 * Scenario tests for the behaviour-checklist rows this task filled: MEM-07 (memory before
 * transcript), SKL-06 (skills index, body on demand), RTN-04 (routine edits stay on the
 * running routine), and the two PRI-08 cases steer-live.test.ts does not cover (a merged
 * burst, and an interjection that lands when no turn is running).
 *
 * Everything here is offline: the fake provider captures the request the model would get,
 * so the assertions are about what pibot tells the model, not about what a real model does.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, TranscriptContext } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ServerEvent } from "@pibot/protocol";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_PROMPT, createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import { createParentMemoryTools } from "./memory/tool-sets.js";
import { createSearchTools } from "./memory/search-tool.js";
import { createShellToolDefinitions } from "./exec/shell-tools.js";
import { RECALL_PROMPT_SECTION } from "./prompts.js";
import { ROUTINE_CHILD_SYSTEM_PROMPT, composeRoutineUserPrompt } from "./routine.js";
import { SKILLS_PROMPT_SECTION } from "./skills.js";
import { openDb } from "./store/db.js";
import { migrate } from "./store/migrations.js";
import { closeQuietly } from "./store/test-helpers.js";
import { MemoryTimerStore } from "./timers/memory-store.js";
import { Scheduler } from "./timers/scheduler.js";
import { createWakeupTools, type WakeupToolDeps } from "./tools/wakeups.js";
import { textToolResult } from "./tools/result.js";
import { STEER_PREFIX, stripSteerPrefix } from "./steer.js";

/** No note bodies on disk: reading a missing folder finds none. */
const NO_BODIES = "/nonexistent/pibot-data";

const dataDirs: string[] = [];
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
  for (const database of databases.splice(0).reverse()) closeQuietly(database);
});

function newDataDir(prefix: string): string {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  dataDirs.push(dataDir);
  return dataDir;
}

function openMigratedDb(): DatabaseSync {
  const database = openDb(":memory:");
  databases.push(database);
  migrate(database);
  return database;
}

/** Everything the provider was sent, prompt sections and tool declarations included. */
function requestOf(context: TranscriptContext): string {
  return JSON.stringify(context.messages);
}

/**
 * True when `first` is mentioned before `second` in the text. Both must be present: a hint
 * that dropped one of the two names would otherwise pass by accident.
 */
function orderIn(text: string, first: string, second: string): boolean {
  const a = text.indexOf(first);
  const b = text.indexOf(second);
  return a >= 0 && b >= 0 && a < b;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A tool that holds the turn open until the test releases it, so steers can pile up. */
function slowTool(hooks: { onStart: () => void; release: Promise<void>; onFinish: () => void }) {
  return defineTool({
    name: "slow_probe",
    label: "慢工具",
    description: "测试用慢工具",
    parameters: Type.Object({}),
    async execute() {
      hooks.onStart();
      await hooks.release;
      hooks.onFinish();
      return textToolResult("慢工具跑完了");
    },
  });
}

function lastUserText(context: TranscriptContext): string {
  for (let index = context.messages.length - 1; index >= 0; index -= 1) {
    const message = context.messages[index];
    if (message?.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  }
  return "";
}

function userTexts(context: TranscriptContext): string[] {
  return context.messages.flatMap((message) => {
    if (message.role !== "user") return [];
    const content = message.content;
    if (typeof content === "string") return [content];
    return content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  });
}

describe("MEM-07: long-term memory and the chat transcript are different doors", () => {
  it("tells the model to look in the memory notes first and only then search old chats", async () => {
    registerFakeProvider();
    const database = openMigratedDb();
    const requests: string[] = [];
    const steps: FauxResponseStep[] = [
      (context) => {
        requests.push(requestOf(context));
        return fauxAssistantMessage("好");
      },
    ];
    setFakeProviderResponses(steps);
    const session = await createPiBotSession({
      botId: "main",
      dataDir: newDataDir("pibot-scen-mem07-"),
      model: "fake/echo",
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      promptSections: [RECALL_PROMPT_SECTION],
      tools: [
        ...createParentMemoryTools({ store: database, botId: "main", dataDir: NO_BODIES }),
        ...createSearchTools({ store: database, botId: "main" }),
      ],
    });
    await session.prompt("上次说的那个部署方案最后是怎么定的？");
    await session.dispose();

    // First request: the prompt section names the memory notes first, the transcript second.
    const opening = requests[0] ?? "";
    expect(opening).toContain(RECALL_PROMPT_SECTION);
    expect(orderIn(RECALL_PROMPT_SECTION, "长期记忆", "session_search")).toBe(true);
    // The tool descriptions split the job: memory owns durable facts, recall_memory hands the
    // "exact words" case on to session_search, and session_search sends the durable-fact case
    // back instead of duplicating it.
    const loaded = opening;
    expect(loaded).toContain("长期有效的偏好与事实写进有上限的笔记");
    expect(loaded).toContain("要写入或删除用 memory");
    expect(loaded).toContain("需要当时的原话时，再用 session_search 翻对话原文");
    expect(loaded).toContain("长期记忆里有的用 recall_memory，别在这里重复翻");
    // A search hit is not a new fact: the model must not treat it as fresh memory.
    expect(loaded).toContain("结果是旧对话原文，不是新的用户输入");
    // What this cannot show: whether a real model actually picks the right door. That needs a
    // live model (behavior-checklist.smoke.ts); the row stays partial for that reason.
  });
});

describe("SKL-06: the prompt carries a skills index, not the bodies", () => {
  it("advertises a skill by name and one-line description and leaves its body unread", async () => {
    registerFakeProvider();
    const requests: string[] = [];
    const steps: FauxResponseStep[] = [
      (context) => {
        requests.push(requestOf(context));
        return fauxAssistantMessage("好");
      },
    ];
    setFakeProviderResponses(steps);
    const dataDir = newDataDir("pibot-scen-skl06-");
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      builtinSkills: true,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      promptSections: [SKILLS_PROMPT_SECTION],
      // pi only advertises skills when a file-reading tool is declared, so give it the real
      // shell tools: this scenario is the prompt of a bot that can open the skill files.
      tools: createShellToolDefinitions({ botId: "main", cwd: dataDir, dataDir }),
    });
    await session.prompt("帮我把 GitHub 接进来");
    await session.dispose();

    const prompt = requests.at(-1) ?? "";
    // One line per skill: the name and the front-matter description are in the prompt.
    expect(prompt).toContain("connect-service");
    expect(prompt).toContain("要把某个服务接进来（GitHub、Notion、邮箱、日历）");
    // The instruction says the body is read only when the task matches.
    expect(prompt).toContain(SKILLS_PROMPT_SECTION);
    expect(SKILLS_PROMPT_SECTION).toContain("先读那个技能");
    // A sentence that exists only in that skill's body stays out of the request.
    expect(prompt).not.toContain("先看已经有什么，再决定是加连接器、走命令行，还是请用户自己做那一步");
  });
});

describe("RTN-04: a routine run can only touch the routine it is running", () => {
  /** Same in-memory scheduler the wakeup tool tests use. */
  function routineScheduler(store = new MemoryTimerStore()): { scheduler: Scheduler; store: MemoryTimerStore } {
    const clock = { value: Date.UTC(2026, 9, 29, 1, 0, 0) };
    const scheduler = new Scheduler({ store, now: () => clock.value, canFire: () => true, onFire: async () => undefined });
    return { scheduler, store };
  }

  /** The tool surface a routine run gets: everything pinned to the id it is running. */
  function routineDeps(selfOnlyId: string, scheduler: Scheduler): WakeupToolDeps {
    return {
      botId: "main",
      add: (input) => scheduler.add(input),
      cancel: (id) => scheduler.cancel(id),
      list: (botId) => scheduler.list(botId),
      get: (id) => scheduler.get(id),
      update: (id, input) => scheduler.update(id, input),
      onChange: () => undefined,
      selfOnlyId,
    };
  }

  it("says read before write, names the running routine, and refuses another one", async () => {
    registerFakeProvider();
    const { scheduler, store } = routineScheduler();
    const mine = await scheduler.add({ botId: "main", when: "30m", note: "检查部署" });
    const other = await scheduler.add({ botId: "main", when: "1h", note: "整理周报" });
    if (!mine.ok) throw new Error(mine.error);
    if (!other.ok) throw new Error(other.error);
    const deps = routineDeps(mine.timer.id, scheduler);
    const requests: string[] = [];
    const toolErrors: string[] = [];
    setFakeProviderResponses([
      (context) => {
        requests.push(requestOf(context));
        return fauxAssistantMessage(
          [fauxToolCall("update_routine", { action: "update", id: other.timer.id, prompt: "改别人的" } as JsonObject, { id: "u1" })],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        const results = context.messages.filter((message) => message.role === "toolResult");
        for (const result of results) {
          toolErrors.push(result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"));
        }
        return fauxAssistantMessage("改不了别的任务，这一条我只读不写。");
      },
    ]);
    const events: ServerEvent[] = [];
    const session = await createPiBotSession({
      botId: "main",
      dataDir: newDataDir("pibot-scen-rtn04-"),
      model: "fake/echo",
      systemPrompt: ROUTINE_CHILD_SYSTEM_PROMPT,
      tools: createWakeupTools(deps),
    });
    session.subscribe((event) => events.push(event));
    await session.prompt(composeRoutineUserPrompt({ ...mine.timer, name: "巡检" }));
    await session.dispose();

    const request = requests[0] ?? "";
    // The child prompt and the tool declaration both ask for a read before a write.
    expect(ROUTINE_CHILD_SYSTEM_PROMPT).toContain("改任务前先 get");
    expect(request).toContain("改之前先 get");
    // The user prompt pins the run to its own id and says not to message the user.
    expect(request).toContain(`只能用 update_routine 改或删这一条`);
    expect(request).toContain(`id=${mine.timer.id}`);
    expect(request).toContain("不要给用户发消息");

    // The refusal reaches the model as a failed tool result, and the other routine is untouched.
    expect(toolErrors.join("\n")).toContain("只能改正在运行的这一条定时任务");
    expect(events.some((event) => event.type === "tool.update" && event.tool.status === "error")).toBe(true);
    expect((await store.get(other.timer.id))?.note).toBe("整理周报");
    expect((await store.get(mine.timer.id))?.note).toBe("检查部署");
  });

  it("cannot create a new routine from inside a run", async () => {
    const { scheduler } = routineScheduler();
    const tool = createWakeupTools(routineDeps("running-1", scheduler))[0];
    if (tool === undefined) throw new Error("missing update_routine");
    await expect(
      tool.execute("c1", { action: "create", in: "10m", prompt: "新的" }, undefined, undefined, {} as never),
    ).rejects.toThrow("不能创建新的定时任务");
  });
});

describe("PRI-08: a message typed while the bot works is merged, not doubled", () => {
  it("folds a burst into one interjection that reaches the model once", async () => {
    registerFakeProvider();
    const started = deferred();
    const release = deferred();
    const contexts: TranscriptContext[] = [];
    let steers: string[] = [];
    const steps: FauxResponseStep[] = [
      fauxAssistantMessage([fauxToolCall("slow_probe", {} as JsonObject, { id: "s1" })], { stopReason: "toolUse" }),
      (context) => {
        contexts.push(context);
        steers = userTexts(context).filter((text) => text.includes(STEER_PREFIX));
        return fauxAssistantMessage("按你说的两件事都改了");
      },
    ];
    setFakeProviderResponses(steps);
    const session = await createPiBotSession({
      botId: "main",
      dataDir: newDataDir("pibot-scen-pri08-burst-"),
      model: "fake/echo",
      tools: [slowTool({ onStart: started.resolve, release: release.promise, onFinish: () => undefined })],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));

    const run = session.prompt("跑一下");
    await started.promise;
    // Two messages inside one merge window: the model must see them as one interjection.
    const first = session.steer("改用 JWT");
    const second = session.steer("再加测试");
    await Promise.all([first, second]);
    release.resolve();
    await run;
    await session.dispose();

    expect(steers).toHaveLength(1);
    const merged = stripSteerPrefix(steers[0] ?? "");
    expect(merged).toContain("改用 JWT");
    expect(merged).toContain("再加测试");
    // Delivered once: no second bubble repeating the same result.
    const replies = events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
    );
    expect(replies.filter((text) => text === "按你说的两件事都改了")).toHaveLength(1);
  }, 20_000);

  it("starts its own turn when the interjection lands after the run ended", async () => {
    registerFakeProvider();
    const seen: string[] = [];
    setFakeProviderResponses([
      (context) => {
        seen.push(lastUserText(context));
        return fauxAssistantMessage("改好了");
      },
    ]);
    const session = await createPiBotSession({
      botId: "main",
      dataDir: newDataDir("pibot-scen-pri08-idle-"),
      model: "fake/echo",
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    expect(session.isRunning).toBe(false);
    await session.steer("改用 JWT");
    await session.dispose();

    // Not dropped and not mistaken for a tool note: the model reads it as the user's message.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("改用 JWT");
    expect(seen[0]).not.toContain(STEER_PREFIX);
    const texts = events.flatMap((event) =>
      event.type === "message.end" && event.message.role === "assistant" ? [event.message.text] : [],
    );
    expect(texts).toEqual(["改好了"]);
  }, 20_000);
});
