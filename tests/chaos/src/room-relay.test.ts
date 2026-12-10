import type { BotConfigView, RoomConfigView, RoomView } from "@pibot/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  apiJson,
  bootstrapAuth,
  ChaosWs,
  makeTempDataDir,
  removeDir,
  startServer,
  waitFor,
  type ServerHandle,
} from "./harness.js";

/**
 * Scenario 4 (black box): every new line wakes every other member (625fb33), so two fake-model
 * bots in a 2-member room keep answering each other until the relay budget is spent and the room
 * pauses with the Chinese notice. The owner's line is free and wakes both; each member post spends
 * one unit of members × RELAY_CAP_MULTIPLIER. A human "@main 继续" resumes it without losing human
 * messages.
 */

const RELAY_CAP_NOTICE = "接力先停在这里，发条消息就能接着聊";
/** packages/core/src/rooms/errors.ts */
const RELAY_CAP_MULTIPLIER = 3;
const MEMBERS = 2;
const ROOM_ID = "chaos-room";

describe("chaos: room relay cap", () => {
  let handle: ServerHandle | undefined;
  let ws: ChaosWs | undefined;
  let dataDir: string | undefined;

  afterEach(async () => {
    ws?.close();
    ws = undefined;
    await handle?.stop();
    handle = undefined;
    if (dataDir !== undefined) {
      await removeDir(dataDir);
      dataDir = undefined;
    }
  });

  it("pauses at the cap with a Chinese notice and resumes on a human message", async () => {
    dataDir = await makeTempDataDir("room");
    const server = await startServer({ dataDir });
    handle = server;
    const { token } = await bootstrapAuth(server.baseUrl);

    const helper = await apiJson<BotConfigView>(server.baseUrl, token, "/api/v1/bots", {
      method: "POST",
      body: JSON.stringify({ id: "helper", name: "助手", model: "fake/echo" }),
    });
    expect(helper.id).toBe("helper");

    const room = await apiJson<RoomConfigView>(server.baseUrl, token, "/api/v1/rooms", {
      method: "POST",
      body: JSON.stringify({
        id: ROOM_ID,
        name: "混沌群",
        memberIds: ["main", "helper"],
        adminId: "main",
      }),
    });
    expect(room.memberIds).toEqual(["main", "helper"]);

    ws = await ChaosWs.connect(server.baseUrl, token);

    const firstSend = await ws.request({ type: "room.send", roomId: ROOM_ID, text: "@main @helper 开始" });
    expect(firstSend.type).toBe("ack");

    const paused = await waitFor(
      "room paused at relay cap",
      async () => {
        const result = await ws?.request({ type: "rooms.list" });
        if (result?.type !== "rooms.list") return undefined;
        const view: RoomView | undefined = result.rooms.find((item) => item.id === ROOM_ID);
        return view?.paused === true ? view : undefined;
      },
      40_000,
    );
    expect(paused.queue).toEqual([]);

    const history = await ws.request({ type: "room.history", roomId: ROOM_ID });
    if (history.type !== "room.history") throw new Error(`unexpected result: ${history.type}`);

    const notices = history.messages.filter((message) => message.text === RELAY_CAP_NOTICE);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.role).toBe("system");
    expect(notices[0]?.botId).toBe("");

    // The owner woke both members; after that only budgeted wakes started turns. The member whose
    // post found the budget gone paused the room, and the other one's next turn, if it was still
    // queued behind its running turn, was dropped with the queue.
    const assistantMessages = history.messages.filter((message) => message.role === "assistant");
    const budget = RELAY_CAP_MULTIPLIER * MEMBERS;
    expect(assistantMessages.length).toBeGreaterThanOrEqual(MEMBERS + budget - 1);
    expect(assistantMessages.length).toBeLessThanOrEqual(MEMBERS + budget);
    for (const botId of ["main", "helper"]) {
      expect(assistantMessages.filter((message) => message.botId === botId).length).toBeGreaterThanOrEqual(budget / MEMBERS);
    }
    expect(history.messages.some((message) => message.role === "system" && message.text.startsWith("出错了"))).toBe(false);

    // Paused means paused: nobody speaks again until the owner writes.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const still = await ws.request({ type: "room.history", roomId: ROOM_ID });
    if (still.type !== "room.history") throw new Error(`unexpected result: ${still.type}`);
    expect(still.messages.filter((message) => message.role === "assistant")).toHaveLength(assistantMessages.length);

    const humanMessages = history.messages.filter((message) => message.role === "user");
    expect(humanMessages.map((message) => message.text)).toEqual(["@main @helper 开始"]);

    // Wait for a NEW room.update after this point: the pre-pause events already
    // in the recorded log must not satisfy the predicate.
    const startIndex = ws.received.length;
    const resumed = waitFor(
      "room speaking again after human message",
      () => {
        for (let index = startIndex; index < (ws?.received.length ?? 0); index += 1) {
          const event = ws?.received[index];
          if (
            event?.type === "room.update" &&
            event.room.id === ROOM_ID &&
            !event.room.paused &&
            event.room.speakingBotIds.length > 0
          ) {
            return event.room;
          }
        }
        return undefined;
      },
      40_000,
    );

    const resumeSend = await ws.request({ type: "room.send", roomId: ROOM_ID, text: "@main 继续" });
    expect(resumeSend.type).toBe("ack");
    const speaking = await resumed;
    expect(speaking.paused).toBe(false);
    expect(speaking.speakingBotIds.length).toBeGreaterThan(0);

    const after = await ws.request({ type: "room.history", roomId: ROOM_ID });
    if (after.type !== "room.history") throw new Error(`unexpected result: ${after.type}`);

    const usersAfter = after.messages.filter((message) => message.role === "user");
    expect(usersAfter.map((message) => message.text)).toEqual(["@main @helper 开始", "@main 继续"]);
    expect(after.messages.filter((message) => message.role === "assistant").length).toBeGreaterThan(assistantMessages.length);
    expect(new Set(after.messages.map((message) => message.id)).size).toBe(after.messages.length);
  }, 60_000);
});
