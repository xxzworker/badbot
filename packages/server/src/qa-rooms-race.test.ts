import type { ServerEvent } from "@pibot/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotRuntimeLike, RoomHostLike, SessionPoolLike } from "./contracts.js";
import type { RoomHandlerDependencies } from "./room-handlers.js";
import { createRoomHandlers } from "./room-handlers.js";
import { deliverJobText } from "./runtime/jobs.js";

/**
 * What the server does with a group whose reply or whose job result has nowhere to go
 * (room and job delivery coverage).
 */

const BOT = "main";
const ROOM = "team";

/** A room coded the way core's RoomError is (the HTTP layer maps it by `code`). */
class RoomErrorLike extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function roomHost(options: { deleted?: boolean; followUpThrows?: boolean } = {}): RoomHostLike {
  const deleted = options.deleted === true;
  const missing = (roomId: string): never => {
    throw new RoomErrorLike("not_found", `未找到群聊：${roomId}`);
  };
  return {
    listViews: () => [],
    listConfigs: () => [],
    view: (roomId) =>
      deleted || roomId !== ROOM
        ? undefined
        : {
            id: ROOM,
            name: "协作",
            memberIds: [BOT],
            adminId: BOT,
            speakingBotIds: [],
            queue: [],
            paused: false,
            lastMessageAt: 1,
          },
    replyTarget: () => undefined,
    history: (roomId) => missing(roomId),
    post: async (input) => missing(input.roomId),
    followUp: async () => {
      if (options.followUpThrows === true) throw new Error("database is locked");
    },
    postFromBot: () => undefined,
    abort: async (roomId) => missing(roomId),
    create: () => {
      throw new Error("unused");
    },
    update: () => {
      throw new Error("unused");
    },
    delete: async (roomId) => missing(roomId),
    reset: async (roomId) => missing(roomId),
    assertBotDeletable: () => undefined,
    removeBot: async () => undefined,
    restore: async () => undefined,
    stop: () => undefined,
  };
}

function pool(): { pool: SessionPoolLike; followUps: string[] } {
  const followUps: string[] = [];
  const bot: BotRuntimeLike = {
    botId: BOT,
    busyState: () => ({ running: false, activeJobs: 0, compacting: false }),
    session: {
      botId: BOT,
      isRunning: false,
      prompt: async () => undefined,
      steer: async () => undefined,
      followUp: async (text: string) => {
        followUps.push(text);
      },
      setModel: async () => undefined,
      abort: async () => undefined,
      subscribe: () => () => undefined,
      dispose: async () => undefined,
    },
  };
  return {
    followUps,
    pool: {
      get: () => bot,
      getOrCreate: async () => bot,
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      disposeAll: async () => undefined,
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("qa-rooms-race: a job result with nowhere to go", () => {
  it("falls back to the bot's own chat when the group refuses the result", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { followUps, pool: sessions } = pool();
    await deliverJobText(
      {
        getRooms: () => roomHost({ followUpThrows: true }),
        getPool: () => sessions,
        showUnattendedFailure: () => undefined,
      },
      { id: "j1", botId: BOT, roomId: ROOM, kind: "shell", title: "跑测试", status: "succeeded", startedAt: 1 },
      "做完了",
    );
    // The job's output is not lost: it shows up in the owner's chat instead.
    expect(followUps).toEqual(["做完了"]);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("qa-rooms-race: the room vanished under the owner's action", () => {
  const handlers = (host: RoomHostLike) =>
    createRoomHandlers({ rooms: host } satisfies RoomHandlerDependencies);

  it("answers not_found when the room was deleted before the message arrived", async () => {
    const result = await handlers(roomHost({ deleted: true })).handleRoomSend({ roomId: ROOM, text: "还有人吗" });
    expect(result).toMatchObject({ ok: false, code: "not_found" });
  });

  it("answers not_found when the room was deleted before the stop arrived", async () => {
    const result = await handlers(roomHost({ deleted: true })).handleRoomAbort({ roomId: ROOM });
    expect(result).toMatchObject({ ok: false, code: "not_found" });
  });

  it("answers not_found for the history of a deleted room", () => {
    expect(handlers(roomHost({ deleted: true })).handleRoomHistory({ roomId: ROOM })).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });

});
