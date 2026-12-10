import { describe, expect, it } from "vitest";
import { MemoryTimerStore } from "../timers/memory-store.js";
import { Scheduler } from "../timers/scheduler.js";
import { createWakeupTools, type WakeupToolDeps } from "./wakeups.js";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" && typeof first.text === "string" ? first.text : "";
}

function makeTools(opts?: {
  selfOnlyId?: string;
  store?: MemoryTimerStore;
  scheduler?: Scheduler;
}): {
  tool: ReturnType<typeof createWakeupTools>[number];
  scheduler: Scheduler;
  store: MemoryTimerStore;
  deps: WakeupToolDeps;
} {
  const store = opts?.store ?? new MemoryTimerStore();
  const clock = { value: Date.UTC(2026, 9, 29, 1, 0, 0) };
  const scheduler =
    opts?.scheduler ??
    new Scheduler({
      store,
      now: () => clock.value,
      canFire: () => true,
      onFire: async () => undefined,
    });
  const deps: WakeupToolDeps = {
    botId: "main",
    add: (input) => scheduler.add(input),
    cancel: (id) => scheduler.cancel(id),
    list: (botId) => scheduler.list(botId),
    get: (id) => scheduler.get(id),
    update: (id, input) => scheduler.update(id, input),
    onChange: () => undefined,
  };
  if (opts?.selfOnlyId !== undefined) {
    deps.selfOnlyId = opts.selfOnlyId;
  }
  const tools = createWakeupTools(deps);
  const tool = tools[0];
  if (tool === undefined) {
    throw new Error("missing tool");
  }
  return { tool, scheduler, store, deps };
}

describe("update_routine", () => {
  it.each(["get", "update", "pause", "resume", "delete"])("refuses %s of another bot's routine", async (action) => {
    const { tool, scheduler } = makeTools();
    const added = await scheduler.add({ botId: "other", when: "30m", note: "private routine" });
    if (!added.ok) throw new Error(added.error);
    await expect(tool.execute("foreign", { action, id: added.timer.id, prompt: "changed" }, undefined, undefined, {} as never))
      .rejects.toThrow("没有这条定时任务");
    expect(await scheduler.get(added.timer.id)).toEqual(added.timer);
  });

  it("creates, lists, gets, and deletes a timer", async () => {
    const { tool, scheduler } = makeTools();
    const created = await tool.execute(
      "c1",
      { action: "create", in: "30m", prompt: "检查部署" },
      undefined,
      undefined,
      {} as never,
    );
    expect(textOf(created)).toContain("检查部署");
    expect(textOf(created)).toContain("已设定时任务");

    const listed = await tool.execute("c2", { action: "list" }, undefined, undefined, {} as never);
    expect(textOf(listed)).toContain("检查部署");

    const id = (await scheduler.list("main"))[0]?.id;
    expect(id).toBeDefined();
    const got = await tool.execute(
      "c3",
      { action: "get", id },
      undefined,
      undefined,
      {} as never,
    );
    expect(textOf(got)).toContain("prompt:");
    expect(textOf(got)).toContain("检查部署");

    const deleted = await tool.execute("c4", { action: "delete", id }, undefined, undefined, {} as never);
    // The reply keeps the whole routine: it is the only copy left after a delete.
    expect(textOf(deleted)).toMatch(/^已删除定时任务。原内容如下，误删可照此重建：\nid: .*\n[\s\S]*prompt:\n[\s\S]*检查部署/);
    const after = await tool.execute("c5", { action: "list" }, undefined, undefined, {} as never);
    expect(textOf(after)).toContain("没有待处理");
  });

  it("pauses and resumes", async () => {
    const { tool, scheduler } = makeTools();
    await tool.execute(
      "c1",
      { action: "create", in: "30m", prompt: "盯着部署" },
      undefined,
      undefined,
      {} as never,
    );
    const id = (await scheduler.list("main"))[0]?.id ?? "";
    await tool.execute("c2", { action: "pause", id }, undefined, undefined, {} as never);
    expect((await scheduler.get(id))?.paused).toBe(true);
    await tool.execute("c3", { action: "resume", id }, undefined, undefined, {} as never);
    expect((await scheduler.get(id))?.paused).toBeUndefined();
  });

  it("updates from the saved prompt, not a rewrite from memory", async () => {
    const { tool, scheduler } = makeTools();
    await tool.execute(
      "c1",
      { action: "create", in: "1h", prompt: "原文提示词", name: "部署" },
      undefined,
      undefined,
      {} as never,
    );
    const id = (await scheduler.list("main"))[0]?.id ?? "";
    const got = await tool.execute(
      "c2",
      { action: "get", id },
      undefined,
      undefined,
      {} as never,
    );
    expect(textOf(got)).toContain("原文提示词");
    const updated = await tool.execute(
      "c3",
      { action: "update", id, prompt: "原文提示词\n再看一眼日志" },
      undefined,
      undefined,
      {} as never,
    );
    expect((await scheduler.get(id))?.note).toBe("原文提示词\n再看一眼日志");
    // The reply keeps the overwritten prompt, so a bad rewrite can be undone.
    expect(textOf(updated)).toMatch(/\n原 prompt（改错了可照此改回）：\n原文提示词$/);
  });

  it("schedules a weekday repeat and lists the day set", async () => {    const store = new MemoryTimerStore();
    const clock = { value: new Date(2027, 0, 18, 8, 0, 0).getTime() };
    const scheduler = new Scheduler({
      store,
      now: () => clock.value,
      canFire: () => true,
      onFire: async () => undefined,
    });
    const tools = createWakeupTools({
      botId: "main",
      add: (input) => scheduler.add(input),
      cancel: (id) => scheduler.cancel(id),
      list: (botId) => scheduler.list(botId),
      get: (id) => scheduler.get(id),
      update: (id, input) => scheduler.update(id, input),
      onChange: () => undefined,
    });
    const tool = tools[0];
    if (tool === undefined) throw new Error("missing tool");

    await tool.execute(
      "c1",
      { action: "create", at: "2027-01-18 09:00", days: "1-5", prompt: "检查待办" },
      undefined,
      undefined,
      {} as never,
    );
    const listed = await tool.execute("c2", { action: "list" }, undefined, undefined, {} as never);
    const text = textOf(listed);
    expect(text).toContain("检查待办");
    expect(text).toContain("每周一、周二、周三、周四、周五");
    expect(text).not.toContain("（重复）");
  });

  it("lists a seven-day routine as 每天", async () => {
    const store = new MemoryTimerStore();
    const clock = { value: new Date(2027, 0, 18, 8, 0, 0).getTime() };
    const scheduler = new Scheduler({ store, now: () => clock.value, canFire: () => true, onFire: async () => undefined });
    const tools = createWakeupTools({
      botId: "main",
      add: (input) => scheduler.add(input),
      cancel: (id) => scheduler.cancel(id),
      list: (botId) => scheduler.list(botId),
      get: (id) => scheduler.get(id),
      update: (id, input) => scheduler.update(id, input),
      onChange: () => undefined,
    });
    const tool = tools[0];
    if (tool === undefined) throw new Error("missing tool");
    await tool.execute("c1", { action: "create", at: "2027-01-18 09:00", every: "1d", prompt: "晨报" }, undefined, undefined, {} as never);
    const text = textOf(await tool.execute("c2", { action: "list" }, undefined, undefined, {} as never));
    expect(text).toContain("（每天）");
    expect(text).not.toContain("周日");
  });

  it("says how often a routine comes back", async () => {
    const { tool } = makeTools();
    await tool.execute(
      "c1",
      { action: "create", in: "30m", every: "2h", prompt: "看部署" },
      undefined,
      undefined,
      {} as never,
    );
    await tool.execute(
      "c2",
      { action: "create", in: "30m", prompt: "看日志" },
      undefined,
      undefined,
      {} as never,
    );
    const text = textOf(await tool.execute("c3", { action: "list" }, undefined, undefined, {} as never));
    expect(text).toContain("（每 2 小时）");
    expect(text).toContain("（一次）");
  });

  it("sets an end condition and shows how many runs are left", async () => {
    const { tool, scheduler } = makeTools();
    const created = await tool.execute(
      "c1",
      { action: "create", in: "30m", every: "1d", times: 3, prompt: "提醒喝水" },
      undefined,
      undefined,
      {} as never,
    );
    expect(textOf(created)).toContain("跑 3 次后自动结束");
    const id = (await scheduler.list("main"))[0]?.id ?? "";
    expect((await scheduler.get(id))?.maxRuns).toBe(3);

    const got = textOf(await tool.execute("c2", { action: "get", id }, undefined, undefined, {} as never));
    expect(got).toContain("频率: 每 1 天");
    expect(got).toContain("次数: 已跑 0/3 次");

    const updated = await tool.execute(
      "c3",
      { action: "update", id, times: 5 },
      undefined,
      undefined,
      {} as never,
    );
    expect(textOf(updated)).toContain("跑 5 次后自动结束");
    expect((await scheduler.get(id))?.maxRuns).toBe(5);
  });

  it("refuses an end condition without a repeat", async () => {
    const { tool } = makeTools();
    await expect(
      tool.execute(
        "c1",
        { action: "create", in: "30m", times: 2, prompt: "提醒喝水" },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow("repeat");
  });

  it("rejects days without a wall-clock at", async () => {
    const { tool } = makeTools();
    await expect(
      tool.execute(
        "c1",
        { action: "create", in: "30m", days: "1-5", prompt: "检查待办" },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow("本地时间");
  });

  it("treats old rows without name as the first 20 characters of note", async () => {
    const { tool, store } = makeTools();
    await store.insert({
      id: "old-1",
      botId: "main",
      dueAt: Date.UTC(2026, 9, 29, 2, 0, 0),
      note: "这是一段超过二十个字的旧提醒内容，后面用来截断",
      createdAt: 0,
      status: "pending",
      attempts: 0,
      runs: 0,
    });
    const listed = await tool.execute("c1", { action: "list" }, undefined, undefined, {} as never);
    expect(textOf(listed)).toContain("这是一段超过二十个字的旧提醒");
    expect(textOf(listed)).not.toContain("用来截断");
  });

  it("lets a child only change its own routine", async () => {
    const parent = makeTools();
    await parent.tool.execute(
      "c1",
      { action: "create", in: "30m", prompt: "自己的任务" },
      undefined,
      undefined,
      {} as never,
    );
    await parent.tool.execute(
      "c2",
      { action: "create", in: "1h", prompt: "别人的任务" },
      undefined,
      undefined,
      {} as never,
    );
    const timers = await parent.scheduler.list("main");
    const self = timers.find((timer) => timer.note === "自己的任务");
    const other = timers.find((timer) => timer.note === "别人的任务");
    if (self === undefined || other === undefined) {
      throw new Error("expected two timers");
    }
    const child = makeTools({
      selfOnlyId: self.id,
      store: parent.store,
      scheduler: parent.scheduler,
    });

    await expect(
      child.tool.execute(
        "c3",
        { action: "create", in: "10m", prompt: "新的" },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow("不能创建");

    await expect(
      child.tool.execute(
        "c4",
        { action: "delete", id: other?.id },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow("只能改正在运行的这一条");

    await expect(
      child.tool.execute(
        "c5",
        { action: "pause", id: other?.id },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow("只能改正在运行的这一条");

    const deleted = await child.tool.execute(
      "c6",
      { action: "delete", id: self?.id },
      undefined,
      undefined,
      {} as never,
    );
    expect(textOf(deleted)).toContain("已删除");
  });
});
