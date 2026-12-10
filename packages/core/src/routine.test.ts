import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createPiBotSession } from "./bot-session.js";
import { registerFakeProvider, setFakeProviderResponses } from "./fake-provider.js";
import {
  LATE_NOTE_MIN_MS,
  LAST_RESULT_MAX,
  ROUTINE_CHILD_SYSTEM_PROMPT,
  clipLastResult,
  composeRoutineUserPrompt,
  defaultRoutineName,
  recordRoutineFailure,
  routineDisplayName,
  writeTimerLastResult,
} from "./routine.js";
import { MemoryTimerStore } from "./timers/memory-store.js";
import type { Timer } from "./timers/types.js";
import { createMessageUserTool, MESSAGE_USER_TOOL_NAME } from "./tools/message-user.js";
import { formatRoutineJobFollowUp, ROUTINE_JOB_DELIVERY_RULE } from "./wakeup-format.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function timer(overrides: Partial<Timer> = {}): Timer {
  const result: Timer = {
    id: overrides.id ?? "t1",
    botId: overrides.botId ?? "b1",
    dueAt: overrides.dueAt ?? 1_000,
    note: overrides.note ?? "检查部署结果，没问题就安静",
    createdAt: overrides.createdAt ?? 0,
    status: overrides.status ?? "pending",
    attempts: overrides.attempts ?? 0,
    runs: overrides.runs ?? 0,
  };
  if (overrides.name !== undefined) result.name = overrides.name;
  if (overrides.lastResult !== undefined) result.lastResult = overrides.lastResult;
  if (overrides.status !== undefined) result.status = overrides.status;
  return result;
}

describe("defaultRoutineName", () => {
  it("uses the prompt's first clause, cut to 20 characters", () => {
    expect(defaultRoutineName("  检查部署  ")).toBe("检查部署");
    expect(defaultRoutineName("检查部署结果，没问题就安静")).toBe("检查部署结果");
    expect(defaultRoutineName("盯到合并为止；每天看一次")).toBe("盯到合并为止");
    expect(defaultRoutineName("一二三四五六七八九十一二三四五六七八九十超出")).toBe(
      "一二三四五六七八九十一二三四五六七八九十",
    );
    expect(defaultRoutineName("   ")).toBe("定时任务");
  });
});

describe("routineDisplayName", () => {
  it("prefers a saved name over the prompt", () => {
    expect(routineDisplayName({ name: "巡检", note: "看看邮箱" })).toBe("巡检");
    expect(routineDisplayName({ note: "看看邮箱" })).toBe("看看邮箱");
  });
});

describe("composeRoutineUserPrompt", () => {
  it("quotes the saved prompt and names the timer id", () => {
    const text = composeRoutineUserPrompt(timer({ id: "abc", name: "巡检", dueAt: 1_000 }), { now: 1_000 });
    expect(text).toContain("id=abc");
    expect(text).toContain("「巡检」");
    expect(text).toContain("---\n检查部署结果，没问题就安静\n---");
    expect(text).not.toContain("试跑");
    expect(text).not.toContain("补跑");
  });

  it("says this is an automatic trigger and carries the run's own clock", () => {
    const at = new Date(2026, 9, 30, 14, 5).getTime();
    const text = composeRoutineUserPrompt(timer({ dueAt: at }), { now: at });
    expect(text).toContain("不是用户刚打的字");
    // Weekday included, so a deadline written as "周五前" can be judged.
    expect(text).toContain("现在：10月30日 14:05 周五。");
  });

  it("marks a test run and a late catch-up", () => {
    expect(composeRoutineUserPrompt(timer(), { test: true })).toContain("试跑");
    const late = composeRoutineUserPrompt(timer({ dueAt: 0 }), { late: true, firedAt: 5 * 60_000 });
    expect(late).toContain("补跑");
    expect(late).toContain("晚了");
  });

  it("notices by itself that it is late, so a deferred run is not read as fresh", () => {
    const deferred = composeRoutineUserPrompt(timer({ dueAt: 0 }), { now: LATE_NOTE_MIN_MS });
    expect(deferred).toContain("补跑");
    const onTime = composeRoutineUserPrompt(timer({ dueAt: 0 }), { now: 30_000 });
    expect(onTime).not.toContain("补跑");
    // A test run keeps the saved schedule, so it never claims to be a catch-up.
    expect(composeRoutineUserPrompt(timer({ dueAt: 0 }), { test: true, now: 86_400_000 })).not.toContain("补跑");
  });

  it("tells the child how to report and to stay quiet without filler", () => {
    const text = composeRoutineUserPrompt(timer(), { now: 1_000 });
    expect(text).toContain("没有新情况就只写 NO_REPLY");
    expect(text).toContain("不要写「没变化」「还在等」");
    expect(text).toContain("写一条给主人看的短结果");
    expect(text).toContain("不要给用户发消息");
  });

  it("keeps the child prompt to the routine rules", () => {
    expect(ROUTINE_CHILD_SYSTEM_PROMPT).toContain("不是主机器人");
    expect(ROUTINE_CHILD_SYSTEM_PROMPT).toContain("只能动你正在跑的这一条");
    expect(ROUTINE_CHILD_SYSTEM_PROMPT).toContain("不要假装做到");
    expect(ROUTINE_CHILD_SYSTEM_PROMPT).toContain("先暂停这一条");
    // Nobody watches a routine, so what the saved prompt leaves open stays the owner's call.
    expect(ROUTINE_CHILD_SYSTEM_PROMPT).toContain("没交代的不替主人定");
    // 150 chars, plus that one rule.
    expect(ROUTINE_CHILD_SYSTEM_PROMPT.length).toBeLessThan(200);
  });
});

describe("clipLastResult", () => {
  it("trims and caps length", () => {
    expect(clipLastResult("  ok  ")).toBe("ok");
    const long = "x".repeat(LAST_RESULT_MAX + 10);
    const clipped = clipLastResult(long);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped.length).toBe(LAST_RESULT_MAX);
  });
});

describe("writeTimerLastResult", () => {
  it("merges onto the current row so a one-shot stay fired", async () => {
    const store = new MemoryTimerStore();
    const row = timer({ id: "one", status: "fired", runs: 1, lastResult: "old" });
    await store.insert(row);
    await writeTimerLastResult(store, "one", "  新结果  ");
    const stored = await store.get("one");
    expect(stored?.status).toBe("fired");
    expect(stored?.runs).toBe(1);
    expect(stored?.lastResult).toBe("新结果");
  });
});

describe("recordRoutineFailure", () => {
  const authError = new Error("401 Unauthorized: invalid api key");

  it("pauses after the second auth failure in a row and says how to resume", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer({ name: "巡检" }));
    const first = await recordRoutineFailure(store, "t1", authError);
    expect(first.pauseNotice).toBeUndefined();
    expect(first.text).toContain("身份验证失败");
    expect((await store.get("t1"))?.paused).toBeUndefined();

    const second = await recordRoutineFailure(store, "t1", authError);
    expect(second.pauseNotice).toContain("「巡检」");
    expect(second.pauseNotice).toContain("已暂停");
    expect(second.pauseNotice).toContain("开关");
    expect((await store.get("t1"))?.paused).toBe(true);
  });

  it("starts counting again after a resume or a different failure", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer());
    await recordRoutineFailure(store, "t1", authError);
    await recordRoutineFailure(store, "t1", authError);
    const paused = await store.get("t1");
    if (paused === undefined) throw new Error("missing timer");
    const resumed: Timer = { ...paused };
    delete resumed.paused;
    await store.update(resumed);
    expect((await recordRoutineFailure(store, "t1", authError)).pauseNotice).toBeUndefined();

    const other = await recordRoutineFailure(store, "t1", new Error("socket hang up"));
    expect(other.text).toBe("socket hang up");
    expect((await store.get("t1"))?.lastResult).toBe("socket hang up");
    expect((await recordRoutineFailure(store, "t1", authError)).pauseNotice).toBeUndefined();
    expect((await store.get("t1"))?.paused).toBeUndefined();
  });

  it("treats a missing model key as an auth failure", async () => {
    const store = new MemoryTimerStore();
    await store.insert(timer());
    const missing = new Error("No API key found for provider openai");
    await recordRoutineFailure(store, "t1", missing);
    const second = await recordRoutineFailure(store, "t1", missing);
    expect(second.pauseNotice).toContain("模型与密钥");
  });
});

/**
 * Stands in for the model on the parent turn: a routine follow-up whose result carries
 * "变化：" gets exactly one short line, anything else stays silent. The delivery rule
 * itself is asserted separately, so this only proves the wake ends as it should.
 */
function routineParentModel(): FauxResponseFactory {
  return (context) => {
    const last = context.messages.at(-1);
    if (last === undefined) return fauxAssistantMessage("NO_REPLY");
    const content = last.content;
    const plain =
      typeof content === "string"
        ? content
        : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const change = /变化：([^\n]+)/.exec(plain)?.[1];
    if (change === undefined) return fauxAssistantMessage("NO_REPLY");
    return fauxAssistantMessage([fauxToolCall(MESSAGE_USER_TOOL_NAME, { text: change })], {
      stopReason: "toolUse",
    });
  };
}

describe("routine wake (offline fake model)", () => {
  async function wakeWith(childResult: string): Promise<ServerEvent[]> {
    registerFakeProvider();
    setFakeProviderResponses([routineParentModel(), routineParentModel()]);
    const dataDir = mkdtempSync(join(tmpdir(), "pibot-routine-wake-"));
    dirs.push(dataDir);
    const session = await createPiBotSession({
      botId: "main",
      dataDir,
      model: "fake/echo",
      tools: [createMessageUserTool()],
    });
    const events: ServerEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.prompt(
      formatRoutineJobFollowUp({ title: "定时任务：巡检", status: "succeeded", log: childResult }),
    );
    await session.dispose();
    return events;
  }

  it("says nothing when the run found no change", async () => {
    const events = await wakeWith("NO_REPLY");
    expect(events.some((event) => event.type === "silent.turn")).toBe(true);
    expect(events.filter((event) => event.type === "message.end" && event.message.role === "assistant")).toEqual(
      [],
    );
  });

  it("sends exactly one short result when something changed", async () => {
    const events = await wakeWith("变化：部署失败，日志最后一行是 OOM。");
    const bubbles = events.filter((event) => event.type === "message.end" && event.message.id.startsWith("say:"));
    expect(bubbles).toHaveLength(1);
    const bubble = bubbles[0];
    if (bubble?.type !== "message.end") throw new Error("missing bubble");
    expect(bubble.message.text).toBe("部署失败，日志最后一行是 OOM。");
    expect(bubble.message.text).not.toContain("\n");
  });

  it("gives the parent turn the delivery rule it must follow", () => {
    const followUp = formatRoutineJobFollowUp({
      title: "定时任务：巡检",
      status: "succeeded",
      log: "NO_REPLY",
    });
    expect(followUp).toContain(ROUTINE_JOB_DELIVERY_RULE);
    expect(followUp).toContain("一条短消息");
    expect(followUp).toContain("NO_REPLY");
  });
});
