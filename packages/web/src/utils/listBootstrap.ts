import type { BotView, RoomView } from "@pibot/protocol";

/** Enough of GET /bots and GET /rooms to draw the chat list before the socket answers. */
export interface ListBootstrapBot {
  id: string;
  name: string;
  avatar?: string | null;
}

export interface ListBootstrapRoom {
  id: string;
  name: string;
  avatar?: string | null;
  memberIds: string[];
  adminId: string;
}

export function botViewsFromHttp(bots: readonly ListBootstrapBot[]): BotView[] {
  return bots.map((bot) => ({
    id: bot.id,
    name: bot.name,
    ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
    state: "idle",
    activeJobs: 0,
  }));
}

export function roomViewsFromHttp(rooms: readonly ListBootstrapRoom[]): RoomView[] {
  return rooms.map((room) => ({
    id: room.id,
    name: room.name,
    ...(room.avatar !== undefined ? { avatar: room.avatar } : {}),
    memberIds: room.memberIds,
    adminId: room.adminId,
    speakingBotIds: [],
    queue: [],
    paused: false,
  }));
}
