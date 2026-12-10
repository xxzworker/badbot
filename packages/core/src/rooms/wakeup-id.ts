/**
 * Room members schedule wakeups through the same scheduler as direct chats, which groups timers
 * by owner id and has no room column. A synthetic owner id "room:<roomId>:<botId>" keeps those
 * timers separate from the bot's direct-chat timers and tells the fire path where to deliver.
 * Room ids are validated to lowercase letters, digits and dashes, so the first ":" is the split.
 */
export const ROOM_WAKEUP_PREFIX = "room:";

export function roomWakeupId(roomId: string, botId: string): string {
  return `${ROOM_WAKEUP_PREFIX}${roomId}:${botId}`;
}

export function parseRoomWakeupId(id: string): { roomId: string; botId: string } | undefined {
  if (!id.startsWith(ROOM_WAKEUP_PREFIX)) return undefined;
  const rest = id.slice(ROOM_WAKEUP_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0 || split === rest.length - 1) return undefined;
  return { roomId: rest.slice(0, split), botId: rest.slice(split + 1) };
}
