import { describe, expect, it } from "vitest";
import type { JobRuntime } from "./runtime.js";
import {
  backgroundStarter,
  CHECK_JOB_MAX_CHARS,
  createJobTools,
  type JobToolOptions,
} from "./tools.js";
import { enterRoomTurn } from "../rooms/turn-context.js";

type Execute = (id: string, params: unknown) => Promise<{ content: Array<{ type: string; text?: string }> }>;

function jobTool(runtime: JobRuntime, name: string, options?: JobToolOptions): Execute {
  const tool = createJobTools(runtime, "main", options).find((item) => item.name === name);
  if (tool === undefined) throw new Error(`${name} missing`);
  return tool.execute as unknown as Execute;
}

function checkJob(log: string, tails: number[], kind: "shell" | "agent" = "shell", status = "running"): Execute {
  const runtime = {
    get: () => ({ id: "j1", botId: "main", kind, status, title: "构建" }),
    log: async (_id: string, tail: number) => {
      tails.push(tail);
      return log;
    },
    liveStats: () => undefined,
  } as unknown as JobRuntime;
  return jobTool(runtime, "check_job");
}

describe("backgroundStarter", () => {
  it("starts the job where the turn runs and tells the bot it will be woken", async () => {
    const starts: Array<{ botId: string; command: string; title: string; options: unknown }> = [];
    const runtime = {
      start: async (botId: string, command: string, title: string, options: unknown) => {
        starts.push({ botId, command, title, options });
        return { id: "j1", title, machine: "开发机" };
      },
    } as unknown as JobRuntime;
    const leave = enterRoomTurn("main", "team");
    const text = await backgroundStarter(runtime, "main")({ command: "pnpm test", title: "跑测试", host: "dev-box" });
    leave();
    expect(starts).toEqual([
      { botId: "main", command: "pnpm test", title: "跑测试", options: { roomId: "team", host: "dev-box" } },
    ]);
    expect(text).toContain("已在后台启动「跑测试」（任务 j1，在 开发机 上）");
    expect(text).toContain("结束时会自动叫醒你");
  });

  it("rejects a command ending with a buffering pipe before starting it", async () => {
    const commands: string[] = [];
    const runtime = {
      start: async (_botId: string, command: string, title: string) => {
        commands.push(command);
        return { id: "j1", title };
      },
    } as unknown as JobRuntime;
    const start = backgroundStarter(runtime, "main");
    for (const command of ["pi -p x 2>&1 | tail -40", "make 2>&1 | head -20", "ps aux | grep node"]) {
      await expect(start({ command, title: "写手册" })).rejects.toThrow("去掉");
    }
    expect(commands).toEqual([]);

    const plain = await start({ command: "pnpm test", title: "t" });
    expect(plain).toContain("已在后台启动");
  });
});

describe("check_job", () => {
  const started = Date.now() - 9 * 60_000;

  function runtimeFor(
    job: Record<string, unknown>,
    options: {
      log?: string;
      tails?: number[];
      actions?: string[];
      logPath?: string;
      awaiting?: boolean;
      stats?: { startedAt: number; lastOutputAt: number; logBytes: number } | undefined;
    } = {},
  ): JobRuntime {
    return {
      get: () => ({ id: "j1", botId: "main", kind: "shell", status: "running", title: "写手册", startedAt: started, ...job }),
      log: async (_id: string, tail: number) => {
        options.tails?.push(tail);
        return options.log ?? "";
      },
      liveStats: () => options.stats,
      recentSteps: () => options.actions ?? [],
      logPath: () => options.logPath,
      awaitingApproval: () => options.awaiting ?? false,
    } as unknown as JobRuntime;
  }

  it("gives one status line, the recent actions and the log path", async () => {
    const now = Date.now();
    const runtime = runtimeFor(
      {},
      {
        stats: { startedAt: started, lastOutputAt: now - 3 * 60_000, logBytes: 2048 },
        actions: ["读 README.md", "运行 pnpm test"],
        logPath: "/tmp/j1.log",
      },
    );
    const result = await jobTool(runtime, "check_job")("1", { id: "j1" });
    expect(result.content[0]?.text).toBe(
      [
        "运行中 · 已跑 9 分钟 · 最后输出 3 分钟前",
        "任务：写手册（j1）",
        "最近动作：",
        "- 读 README.md",
        "- 运行 pnpm test",
        "完整日志：/tmp/j1.log",
      ].join("\n"),
    );
  });

  it("keeps only the newest five actions", async () => {
    const actions = ["一", "二", "三", "四", "五", "六", "七"];
    const runtime = runtimeFor({}, { actions });
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1" })).content[0]?.text ?? "";
    expect(text).toContain("- 三\n- 四\n- 五\n- 六\n- 七");
    expect(text).not.toContain("- 一");
  });

  it("says a job is stuck when it has been quiet for long", async () => {
    const now = Date.now();
    const runtime = runtimeFor(
      { startedAt: now - 12 * 60_000 },
      { stats: { startedAt: now - 12 * 60_000, lastOutputAt: now - 7 * 60_000, logBytes: 0 } },
    );
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1" })).content[0]?.text ?? "";
    expect(text.split("\n")[0]).toBe("卡住 · 已跑 12 分钟 · 最后输出 7 分钟前");
  });

  it("says a job is waiting when an approval card is open", async () => {
    const runtime = runtimeFor({}, { awaiting: true, stats: { startedAt: started, lastOutputAt: Date.now(), logBytes: 0 } });
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1" })).content[0]?.text ?? "";
    expect(text.split("\n")[0]).toBe("等确认 · 已跑 9 分钟");
  });

  it("does not put the raw log in the answer by default", async () => {
    const tails: number[] = [];
    const log = `${"旧日志\n".repeat(500)}最后一行：失败`;
    const runtime = runtimeFor({}, { log, tails, logPath: "/tmp/j1.log" });
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1" })).content[0]?.text ?? "";
    expect(tails).toEqual([20]);
    expect(text).not.toContain("—— 原始日志 ——");
    expect(text.length).toBeLessThan(1_000);
    expect(text).toContain("完整日志：/tmp/j1.log");
  });

  it("returns the tail of the log only when asked", async () => {
    const tails: number[] = [];
    const log = `${"开头".repeat(5_000)}\n最后一行：失败`;
    const runtime = runtimeFor({}, { log, tails });
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1", tail: 40 })).content[0]?.text ?? "";
    expect(tails).toEqual([40]);
    expect(text).toContain("—— 原始日志 ——");
    expect(text.endsWith("最后一行：失败")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(CHECK_JOB_MAX_CHARS + 400);
  });

  it("recovers recent actions from the log when none were recorded", async () => {
    const runtime = runtimeFor({}, { log: "第一步\n第二步\n第三步" });
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1" })).content[0]?.text ?? "";
    expect(text).toContain("最近动作：\n- 第一步\n- 第二步\n- 第三步");
  });

  it("ends with how long a finished job took", async () => {
    const runtime = runtimeFor({
      status: "succeeded",
      startedAt: Date.now() - 3 * 60_000,
      endedAt: Date.now() - 60_000,
    });
    const text = (await jobTool(runtime, "check_job")("1", { id: "j1" })).content[0]?.text ?? "";
    expect(text.split("\n")[0]).toBe("已结束（成功） · 用时 2 分钟");
  });

  it("lists this bot's recent jobs when no id is given", async () => {
    const runtime = {
      list: (botId: string) => (botId === "main" ? [{ id: "j1", status: "succeeded", title: "构建" }] : []),
    } as unknown as JobRuntime;
    const result = await jobTool(runtime, "check_job")("1", {});
    expect(result.content[0]?.text).toBe("j1 已结束（成功）：构建");
  });

  it("includes progress in the recent-job list", async () => {
    const runtime = {
      list: () => [{ id: "j1", status: "running", title: "调研", progress: "正在使用 bash" }],
    } as unknown as JobRuntime;
    const result = await jobTool(runtime, "check_job")("1", {});
    expect(result.content[0]?.text).toBe("j1 运行中（正在使用 bash）：调研");
  });

  it("treats another bot's job as missing", async () => {
    const stopped: string[] = [];
    const runtime = {
      get: () => ({ id: "j9", botId: "other", kind: "shell", status: "running", title: "别人的" }),
      log: async () => "秘密",
      stop: (id: string) => {
        stopped.push(id);
        return true;
      },
    } as unknown as JobRuntime;
    await expect(jobTool(runtime, "check_job")("1", { id: "j9" })).rejects.toThrow("找不到后台任务");
    await expect(jobTool(runtime, "stop_job")("1", { id: "j9" })).rejects.toThrow("任务不存在或已经结束");
    expect(stopped).toEqual([]);
  });
});

describe("stop_job all", () => {
  it("stops this bot's running jobs and lists what happened", async () => {
    const stopped: string[] = [];
    const runtime = {
      list: (botId: string) =>
        botId === "main"
          ? [
              { id: "j1", status: "running", title: "a" },
              { id: "j2", status: "succeeded", title: "b" },
              { id: "j3", status: "running", title: "c" },
            ]
          : [],
      stop: (id: string) => {
        stopped.push(id);
        return id !== "j3";
      },
    } as unknown as JobRuntime;
    const result = await jobTool(runtime, "stop_job")("1", { all: true });
    expect(stopped).toEqual(["j1", "j3"]);
    expect(result.content[0]?.text).toBe("已停止：a\n停不了：c");
  });

  it("says so when nothing is running and no asks are waiting", async () => {
    const runtime = {
      list: () => [{ id: "j1", status: "succeeded", title: "a" }],
      stop: () => true,
    } as unknown as JobRuntime;
    const cancelSentAsks = () => [];
    const result = await jobTool(runtime, "stop_job", { cancelSentAsks })("1", { all: true });
    expect(result.content[0]?.text).toBe("没有在跑的任务");
  });

  it("cancels waiting asks even when no job is running", async () => {
    const runtime = { list: () => [], stop: () => true } as unknown as JobRuntime;
    let calledWith = "";
    const result = await jobTool(runtime, "stop_job", {
      cancelSentAsks: (botId) => {
        calledWith = botId;
        return ["Bob", "Carol"];
      },
    })("1", { all: true });
    expect(calledWith).toBe("main");
    expect(result.content[0]?.text).toBe("已取消提问：Bob、Carol");
  });

  it("names cancelled peers after the stopped jobs", async () => {
    const runtime = {
      list: () => [{ id: "j1", status: "running", title: "a" }],
      stop: () => true,
    } as unknown as JobRuntime;
    const result = await jobTool(runtime, "stop_job", { cancelSentAsks: () => ["Bob"] })("1", { all: true });
    expect(result.content[0]?.text).toBe("已停止：a\n已取消提问：Bob");
  });

  it("still needs an id when all is not set", async () => {
    const runtime = { list: () => [], stop: () => true } as unknown as JobRuntime;
    await expect(jobTool(runtime, "stop_job")("1", {})).rejects.toThrow("需要任务 id");
  });
});
