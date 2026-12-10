import { roomTurnFor, withRoomId } from "@pibot/core";
import type { ServerEvent } from "@pibot/protocol";

/**
 * A card is raised by a tool, not by the session stream, so its wait events carry no roomId.
 * While a group turn owns the bot, tag the wait with that room: the owner's private window
 * must not show 等待确认 nor offer a stop button for work that belongs to the group.
 * The card event itself is left as the gate built it: the gate already put the room turn on it
 * (approval.request/ask.request/secret.request carry an optional roomId).
 */
export function stampRoomTurn(event: ServerEvent, roomId: string): ServerEvent {
  const [stamped] = withRoomId([event], roomId);
  return stamped ?? event;
}

/** The emit hook the approval/ask/secret gates are wired to (see runtime/jobs.ts). */
export function roomTurnEmitter(
  emit: (event: ServerEvent) => void,
  roomOf: (botId: string) => string | undefined = roomTurnFor,
): (event: ServerEvent) => void {
  return (event) => {
    const botId = "botId" in event ? event.botId : undefined;
    const roomId = botId === undefined ? undefined : roomOf(botId);
    emit(roomId === undefined ? event : stampRoomTurn(event, roomId));
  };
}
