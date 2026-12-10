/**
 * create_room / update_room — let a private-chat assistant build a group of assistants without
 * opening the web UI. Both delegate to RoomRuntime.create/update, so validation, persistence and
 * the room.update broadcast are exactly the ones the web room modal uses.
 */
import { randomUUID } from "node:crypto";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { CreateRoomRequest, RoomConfigView, UpdateRoomRequest } from "@pibot/protocol";
import { Type } from "typebox";
import { textToolResult } from "./result.js";

export const CREATE_ROOM_TOOL_NAME = "create_room";
export const UPDATE_ROOM_TOOL_NAME = "update_room";

export interface RoomAdminBot {
  id: string;
  name: string;
}

export interface RoomAdminToolDeps {
  selfBotId: string;
  listRooms: () => readonly RoomConfigView[];
  listBots: () => readonly RoomAdminBot[];
  createRoom: (input: CreateRoomRequest) => RoomConfigView;
  updateRoom: (id: string, patch: UpdateRoomRequest) => RoomConfigView;
  newRoomId?: () => string;
}

const createSchema = Type.Object({
  name: Type.String({ description: "群名" }),
  members: Type.Array(Type.String(), {
    description: "一起讨论的助手 id 或名字，至少一个（你自己会自动加入，不用写）",
  }),
  topic: Type.Optional(Type.String({ description: "群说明：每个成员都能看到的补充要求" })),
});

const updateSchema = Type.Object({
  room: Type.String({ description: "群聊 id 或名称" }),
  add: Type.Optional(Type.Array(Type.String(), { description: "要加入的助手 id 或名字" })),
  remove: Type.Optional(Type.Array(Type.String(), { description: "要移出的助手 id 或名字" })),
  name: Type.Optional(Type.String({ description: "新的群名" })),
  topic: Type.Optional(Type.String({ description: "新的群说明；传空字符串可清空" })),
});

function resolveBotId(bots: readonly RoomAdminBot[], token: string): string {
  const query = token.trim();
  if (query === "") throw new Error("请填写助手 id 或名字");
  const byId = bots.find((bot) => bot.id === query);
  if (byId !== undefined) return byId.id;
  const exact = bots.filter((bot) => bot.name === query);
  const [exactOnly] = exact;
  if (exact.length === 1 && exactOnly !== undefined) return exactOnly.id;
  const lower = query.toLowerCase();
  const loose = bots.filter((bot) => bot.name.toLowerCase() === lower);
  const [looseOnly] = loose;
  if (loose.length === 1 && looseOnly !== undefined) return looseOnly.id;
  const available = bots.map((bot) => `${bot.id}（${bot.name}）`).join("、");
  throw new Error(
    available === "" ? `找不到助手「${query}」` : `找不到助手「${query}」。可选：${available}`,
  );
}

function resolveRoom(rooms: readonly RoomConfigView[], token: string): RoomConfigView | undefined {
  const query = token.trim();
  if (query === "") return undefined;
  const byId = rooms.find((room) => room.id === query);
  if (byId !== undefined) return byId;
  const byName = rooms.filter((room) => room.name === query);
  return byName.length === 1 ? byName[0] : undefined;
}

export function createCreateRoomTool(deps: RoomAdminToolDeps) {
  const newRoomId =
    deps.newRoomId ?? (() => `room-${randomUUID().replace(/-/g, "").slice(0, 8)}`);
  return defineTool({
    name: CREATE_ROOM_TOOL_NAME,
    label: "建群聊",
    description:
      "建一个群聊，让几个助手一起讨论。只在用户明确要建群，或任务确实需要多个助手长期协作时用；拿不准就先问用户。只问一个问题不要建群，一对一请用 ask_bot。你自己会成为群成员和管理员。建好后用一两句话告诉用户建了什么群、拉了谁。",
    parameters: createSchema,
    async execute(_toolCallId, params) {
      const bots = deps.listBots();
      const memberIds = [deps.selfBotId];
      for (const token of params.members) {
        const id = resolveBotId(bots, token);
        if (!memberIds.includes(id)) memberIds.push(id);
      }
      if (memberIds.length === 1) {
        throw new Error("群聊至少要有另一个助手；只问一个助手请用 ask_bot");
      }
      const room = deps.createRoom({
        id: newRoomId(),
        name: params.name,
        memberIds,
        adminId: deps.selfBotId,
        ...(params.topic !== undefined ? { topic: params.topic } : {}),
      });
      const names = room.memberIds
        .map((id) => bots.find((bot) => bot.id === id)?.name ?? id)
        .join("、");
      return textToolResult(`已建群「${room.name}」（id: ${room.id}），成员：${names}。`);
    },
  });
}

export function createUpdateRoomTool(deps: RoomAdminToolDeps) {
  return defineTool({
    name: UPDATE_ROOM_TOOL_NAME,
    label: "改群聊",
    description:
      "修改你管理的群聊：加人、移人、改名或改群说明。只有群管理员能用。不要用它删除群聊：删除只能在网页里操作。改完用一句话告诉用户。",
    parameters: updateSchema,
    async execute(_toolCallId, params) {
      const rooms = deps.listRooms();
      const room = resolveRoom(rooms, params.room);
      if (room === undefined) throw new Error("找不到这个群聊");
      if (room.adminId !== deps.selfBotId) throw new Error("只有群管理员能修改群聊");
      const bots = deps.listBots();
      const add = params.add ?? [];
      const remove = params.remove ?? [];
      const memberIds = [...room.memberIds];
      for (const token of add) {
        const id = resolveBotId(bots, token);
        if (!memberIds.includes(id)) memberIds.push(id);
      }
      for (const token of remove) {
        const id = resolveBotId(bots, token);
        if (!memberIds.includes(id)) throw new Error(`群聊里没有「${token.trim()}」`);
        if (id === deps.selfBotId) throw new Error("管理员不能把自己移出群聊");
        memberIds.splice(memberIds.indexOf(id), 1);
      }
      const patch: UpdateRoomRequest = {};
      if (add.length > 0 || remove.length > 0) patch.memberIds = memberIds;
      if (params.name !== undefined) patch.name = params.name;
      if (params.topic !== undefined) patch.topic = params.topic;
      if (Object.keys(patch).length === 0) throw new Error("没有要修改的内容");
      const updated = deps.updateRoom(room.id, patch);
      return textToolResult(
        `已更新群聊「${updated.name}」（${String(updated.memberIds.length)} 人）`,
      );
    },
  });
}

/** Both room-admin tools; register them only outside room turns. */
export function createRoomAdminTools(deps: RoomAdminToolDeps): unknown[] {
  return [createCreateRoomTool(deps), createUpdateRoomTool(deps)];
}
