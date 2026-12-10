export type RoomErrorCode = "not_found" | "validation" | "conflict" | "unusable";

/** User-visible `message` is Chinese. */
export class RoomError extends Error {
  readonly code: RoomErrorCode;
  readonly fields?: Record<string, string>;

  constructor(code: RoomErrorCode, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = "RoomError";
    this.code = code;
    if (fields !== undefined) this.fields = fields;
  }
}

/**
 * Member posts that wake the others per owner message: members × this. Every post counts, the
 * first answers to the owner too, so it is generous; past it the room rests until the owner writes.
 */
export const RELAY_CAP_MULTIPLIER = 3;
export const MIN_ROOM_MEMBERS = 2;
export const MAX_ROOM_MEMBERS = 8;
export const RELAY_CAP_NOTICE = "接力先停在这里，发条消息就能接着聊";
/** Rides with the last turn the cap allows, so the chat ends on its own instead of on the notice. */
export const RELAY_LAST_TURN_NOTE =
  "（群里这一阵聊得够多了：这条请收尾，有结论就一两句说结论，没有就只回复 NO_REPLY，不要再派新活。）";

/**
 * Notes older versions put into transcripts. Nothing sends them any more; they stay here so a
 * transcript that holds one is still recognised as a room prompt, not as the owner talking in 私聊.
 */
export const LEGACY_RELAY_LAST_TURN_NOTE = "（本轮接力快到上限：这条请收尾，不要再 @ 其他成员。）";
export const LEGACY_ROOM_QUIET_CHECK_NOTE =
  "（群里安静下来了，现在没人在接着做。你自己说过要做的现在就开工，久的放后台；别人还有没做完的就 @ 该做的人接手；已经做完、在等用户或在等后台任务，就只回复 NO_REPLY。）";

/** Sent once when a member's turn ended after tool calls without posting anything. */
export const ROOM_REPLY_NUDGE = "（你这轮还没在群里说话：把结果用一两句话写进回复。确实不用说，就只回复 NO_REPLY。）";

/**
 * Rides with the turn a restart cut short in the middle of a tool step: the member has steps on
 * record but never said anything, so it answers now without running the side effects again.
 */
export const RESTART_INTERRUPTED_NOTE =
  "（上一轮做到一半 BadBot 重启了，你还没在群里说话。先确认已经做过的步骤，不要重复有副作用的操作，再把结论补上。）";
