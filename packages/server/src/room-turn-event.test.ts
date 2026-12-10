import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it } from "vitest";
import { stampRoomTurn, roomTurnEmitter } from "./room-turn-event.js";

const ROOM = "team";
const BOT = "main";

describe("stampRoomTurn: what a card raises inside a group turn", () => {
  it("tags the wait and the turn state with the room that owns them", () => {
    expect(stampRoomTurn({ type: "turn.state", botId: BOT, state: "waiting_approval" }, ROOM)).toEqual({
      type: "turn.state",
      botId: BOT,
      state: "waiting_approval",
      roomId: ROOM,
    });
    expect(
      stampRoomTurn(
        { type: "bot.activity", botId: BOT, activity: { kind: "waiting_input", label: "等你选择", since: 5 } },
        ROOM,
      ),
    ).toEqual({
      type: "bot.activity",
      botId: BOT,
      activity: { kind: "waiting_input", label: "等你选择", since: 5, roomId: ROOM },
    });
  });

  it("leaves the card alone: the gate already stamped the room it belongs to", () => {
    const request: ServerEvent = {
      type: "approval.request",
      approvalId: "a-1",
      botId: BOT,
      command: "rm -rf build",
      reason: "危险命令需要确认",
      allowChat: true,
    };
    expect(stampRoomTurn(request, ROOM)).toEqual(request);
    const resolved: ServerEvent = { type: "approval.resolved", approvalId: "a-1", decision: "allow" };
    expect(stampRoomTurn(resolved, ROOM)).toEqual(resolved);
  });

  it("keeps the bare 'card answered' clear reachable by every view", () => {
    const cleared: ServerEvent = { type: "bot.activity", botId: BOT, activity: null };
    expect(stampRoomTurn(cleared, ROOM)).toEqual(cleared);
  });
});

describe("roomTurnEmitter: what the gates hand to the broadcaster", () => {
  const collect = (roomOf: (botId: string) => string | undefined) => {
    const events: ServerEvent[] = [];
    const emit = roomTurnEmitter((event) => events.push(event), roomOf);
    return { events, emit };
  };

  it("tags a group turn's wait with the room", () => {
    const { events, emit } = collect((botId) => (botId === BOT ? ROOM : undefined));
    emit({ type: "turn.state", botId: BOT, state: "waiting_approval" });
    expect(events).toEqual([{ type: "turn.state", botId: BOT, state: "waiting_approval", roomId: ROOM }]);
  });

  it("touches nothing while the bot's turn is its private chat", () => {
    const { events, emit } = collect(() => undefined);
    const activity: ServerEvent = {
      type: "bot.activity",
      botId: BOT,
      activity: { kind: "waiting_approval", label: "等待你确认", since: 5 },
    };
    emit(activity);
    expect(events).toEqual([activity]);
  });

  it("passes an event with no bot through unchanged", () => {
    const { events, emit } = collect(() => ROOM);
    const resolved: ServerEvent = { type: "approval.resolved", approvalId: "a-1", decision: "deny" };
    emit(resolved);
    expect(events).toEqual([resolved]);
  });
});
