import type { JobView } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotRuntimeLike, RoomHostLike, SessionPoolLike } from "../contracts.js";
import { createFailureNotifier, deliverJobText } from "./jobs.js";

const BOT = "main";
const ROOM = "team";

function job(overrides: Partial<JobView> = {}): JobView {
  return {
    id: "j1",
    botId: BOT,
    roomId: ROOM,
    kind: "shell",
    title: "跑测试",
    status: "succeeded",
    startedAt: 1,
    ...overrides,
  };
}

/** A job the owner started in the plain 1:1 chat. */
function jobWithoutRoom(): JobView {
  const base = job();
  const { roomId: _roomId, ...rest } = base;
  void _roomId;
  return rest;
}

function session() {
  const followUps: string[] = [];
  const completedJobs: string[] = [];
  const bot: BotRuntimeLike = {
    botId: BOT,
    busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
    session: {
      botId: BOT,
      isRunning: false,
      prompt: async () => undefined,
      steer: async () => undefined,
      followUp: async (text, _images, _attachments, _clientId, completedJobId) => {
        followUps.push(text);
        if (completedJobId !== undefined) completedJobs.push(completedJobId);
      },
      setModel: async () => undefined,
      abort: async () => undefined,
      subscribe: () => () => undefined,
      dispose: async () => undefined,
    },
  };
  const pool: SessionPoolLike = {
    get: () => bot,
    getOrCreate: async () => bot,
    subscribe: () => () => undefined,
    dispose: async () => undefined,
    disposeAll: async () => undefined,
  };
  return { followUps, completedJobs, pool };
}

function rooms(options: { memberIds?: string[]; delivered?: string[]; acceptedJobs?: string[] }): RoomHostLike {
  const memberIds = options.memberIds ?? [BOT];
  return {
    listViews: () => [],
    listConfigs: () => [],
    view: (roomId) =>
      roomId === ROOM
        ? {
            id: ROOM,
            name: "协作",
            memberIds,
            adminId: BOT,
            speakingBotIds: [],
            queue: [],
            paused: false,
            lastMessageAt: 1,
          }
        : undefined,
    replyTarget: () => undefined,
    history: () => ({ messages: [], tools: [], hasMore: false }),
    post: async () => undefined,
    followUp: async (roomId, botId, text, delivery) => {
      options.delivered?.push(`${roomId}:${botId}:${text}${delivery?.reopen === true ? " (reopen)" : ""}`);
      if (delivery?.completedJobId !== undefined) options.acceptedJobs?.push(delivery.completedJobId);
    },
    postFromBot: () => undefined,
    abort: async () => undefined,
    create: () => {
      throw new Error("unused");
    },
    update: () => {
      throw new Error("unused");
    },
    delete: async () => undefined,
    reset: async () => undefined,
    assertBotDeletable: () => undefined,
    removeBot: async () => undefined,
    restore: async () => undefined,
    stop: () => undefined,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deliverJobText: where a background result goes back to", () => {
  it("returns to the group the job was started from, reopening it if the relay cap paused it", async () => {
    const { followUps, pool } = session();
    const delivered: string[] = [];
    const acceptedJobs: string[] = [];
    await deliverJobText({ getRooms: () => rooms({ delivered, acceptedJobs }), getPool: () => pool, showUnattendedFailure: () => undefined }, job(), "做完了");
    // Without reopen the room would count the result as bot relay and hold it while paused.
    expect(delivered).toEqual([`${ROOM}:${BOT}:做完了 (reopen)`]);
    expect(followUps).toEqual([]);
    expect(acceptedJobs).toEqual(["j1"]);
  });

  it("does not acknowledge the final result when delivering a running job's quiet notice", async () => {
    const { pool } = session();
    const acceptedJobs: string[] = [];
    await deliverJobText({ getRooms: () => rooms({ acceptedJobs }), getPool: () => pool, showUnattendedFailure: () => undefined }, job({ status: "running" }), "还在运行");
    expect(acceptedJobs).toEqual([]);
  });

  it("falls back to the bot's own chat after the group was deleted", async () => {
    const { followUps, pool } = session();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await deliverJobText({ getRooms: () => undefined, getPool: () => pool, showUnattendedFailure: () => undefined }, job(), "做完了");
    // A job message in the owner's chat, not a silent drop.
    expect(followUps).toEqual(["做完了"]);
    expect(info.mock.calls.map((call) => call[1])).toContain("follow-up: no group to return to, sent to the bot's own chat");
  });

  it("falls back after the bot was removed from the group", async () => {
    const { followUps, pool } = session();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const delivered: string[] = [];
    await deliverJobText(
      { getRooms: () => rooms({ memberIds: ["bob"], delivered }), getPool: () => pool, showUnattendedFailure: () => undefined },
      job(),
      "做完了",
    );
    expect(delivered).toEqual([]);
    expect(followUps).toEqual(["做完了"]);
  });

  it("delivers a private job straight to the owner", async () => {
    const { followUps, completedJobs, pool } = session();
    const info = vi.spyOn(console, "info");
    await deliverJobText(
      { getRooms: () => rooms({}), getPool: () => pool, showUnattendedFailure: () => undefined },
      jobWithoutRoom(),
      "做完了",
    );
    expect(followUps).toEqual(["做完了"]);
    expect(completedJobs).toEqual(["j1"]);
    expect(info).not.toHaveBeenCalled();
  });

  it("does not stamp a final result receipt on a private quiet notice", async () => {
    const { followUps, completedJobs, pool } = session();
    await deliverJobText(
      { getRooms: () => undefined, getPool: () => pool, showUnattendedFailure: () => undefined },
      { ...jobWithoutRoom(), status: "running" }, "还在运行",
    );
    expect(followUps).toEqual(["还在运行"]);
    expect(completedJobs).toEqual([]);
  });

  it("reports a private delivery that failed instead of dropping it", async () => {
    const failures: string[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const broken: SessionPoolLike = {
      get: () => undefined,
      getOrCreate: async () => {
        throw new Error("no session");
      },
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    };
    await deliverJobText(
      { getRooms: () => undefined, getPool: () => broken, showUnattendedFailure: (_botId, prefix) => failures.push(prefix) },
      job(),
      "做完了",
    );
    expect(failures).toEqual(["后台任务「跑测试」的结果没能送达："]);
    expect(info.mock.calls).toHaveLength(1);
  });
});

describe("createFailureNotifier: coalescing burst failure notices per bot", () => {
  function noticePool() {
    const notices = new Map<string, string[]>();
    const makeBot = (botId: string): BotRuntimeLike => ({
      botId,
      busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
      session: {
        botId,
        isRunning: false,
        prompt: async () => undefined,
        steer: async () => undefined,
        followUp: async () => undefined,
        setModel: async () => undefined,
        abort: async () => undefined,
        notice: async (text) => {
          const list = notices.get(botId) ?? [];
          list.push(text);
          notices.set(botId, list);
        },
        subscribe: () => () => undefined,
        dispose: async () => undefined,
      },
    });
    const pool: SessionPoolLike = {
      get: (botId) => makeBot(botId),
      getOrCreate: async (botId) => makeBot(botId),
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    };
    return { notices, pool };
  }

  it("keeps a single job failure notice in its original format", async () => {
    vi.useFakeTimers();
    try {
      const { notices, pool } = noticePool();
      const notify = createFailureNotifier(() => pool, 2000);
      notify(BOT, "后台任务「跑测试」的结果没能送达：", new Error("会话已关闭，结果下次启动时再送。"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(notices.get(BOT)).toEqual(["后台任务「跑测试」的结果没能送达：会话已关闭，结果下次启动时再送。"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("merges a burst of job failures with the same reason into one notice and caps listed titles at 5", async () => {
    vi.useFakeTimers();
    try {
      const { notices, pool } = noticePool();
      const notify = createFailureNotifier(() => pool, 2000);
      const err = new Error("会话已关闭，结果下次启动时再送。");
      for (const title of ["任务一", "任务二", "任务三", "任务四", "任务五", "任务六", "任务七"]) {
        notify(BOT, `后台任务「${title}」的结果没能送达：`, err);
      }
      await vi.advanceTimersByTimeAsync(2000);
      expect(notices.get(BOT)).toEqual([
        "有 7 个后台任务的结果没能送达（「任务一」、「任务二」、「任务三」、「任务四」、「任务五」等 7 个）：会话已关闭，结果下次启动时再送。",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists all job titles without 等 N 个 when 2 to 5 jobs fail together", async () => {
    vi.useFakeTimers();
    try {
      const { notices, pool } = noticePool();
      const notify = createFailureNotifier(() => pool, 2000);
      const err = new Error("会话已关闭，结果下次启动时再送。");
      notify(BOT, "后台任务「三视图移植进生图技能」的结果没能送达：", err);
      notify(BOT, "后台任务「修复 node_modules 并装依赖」的结果没能送达：", err);
      await vi.advanceTimersByTimeAsync(2000);
      expect(notices.get(BOT)).toEqual([
        "有 2 个后台任务的结果没能送达（「三视图移植进生图技能」、「修复 node_modules 并装依赖」）：会话已关闭，结果下次启动时再送。",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not merge different prefixes, different reasons, or different bots", async () => {
    vi.useFakeTimers();
    try {
      const { notices, pool } = noticePool();
      const notify = createFailureNotifier(() => pool, 2000);
      notify(BOT, "后台任务「任务一」的结果没能送达：", new Error("会话已关闭，结果下次启动时再送。"));
      notify(BOT, "后台任务「任务二」的结果没能送达：", new Error("provider down"));
      notify(BOT, "卡片的回答没能交给助手：", new Error("会话已关闭，结果下次启动时再送。"));
      notify("other", "后台任务「别的任务」的结果没能送达：", new Error("会话已关闭，结果下次启动时再送。"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(notices.get(BOT)).toEqual([
        "后台任务「任务一」的结果没能送达：会话已关闭，结果下次启动时再送。",
        "后台任务「任务二」的结果没能送达：provider down",
        "卡片的回答没能交给助手：会话已关闭，结果下次启动时再送。",
      ]);
      expect(notices.get("other")).toEqual([
        "后台任务「别的任务」的结果没能送达：会话已关闭，结果下次启动时再送。",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
