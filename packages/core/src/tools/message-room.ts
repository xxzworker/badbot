import { defineTool } from "@earendil-works/pi-coding-agent";
import type { Attachment } from "@pibot/protocol";
import { Type } from "typebox";
import { MAX_SENT_IMAGES, resolveImageAttachments, type AttachFileDeps } from "./attach-file.js";
import { textToolResult } from "./result.js";

export const MESSAGE_ROOM_TOOL_NAME = "message_room";
export const MESSAGE_ROOM_MAX_CHARS = 4000;

const messageRoomSchema = Type.Object({
  room: Type.String({ description: "群聊 id 或名称" }),
  text: Type.String({ description: "要发到群里的话；只发图片时可以留空" }),
  images: Type.Optional(
    Type.Array(
      Type.Object({
        path: Type.String({ description: "工作区里的图片路径，相对或绝对" }),
        alt: Type.Optional(Type.String({ description: "图片名字或简短说明" })),
      }),
      { description: "最多 4 张图片" },
    ),
  ),
});

export interface RoomRef {
  id: string;
  name: string;
}

export interface MessageRoomToolDeps {
  listRooms: () => readonly RoomRef[];
  post: (roomId: string, text: string, attachments?: Attachment[]) => void;
  /** workspace file access; omit on machines that cannot read the local workspace */
  media?: AttachFileDeps;
}

/** Match a member room by id, or by name when that name is unique. */
export function resolveMemberRoom(rooms: readonly RoomRef[], token: string): RoomRef | undefined {
  const trimmed = token.trim();
  if (trimmed === "") return undefined;
  const byId = rooms.find((room) => room.id === trimmed);
  if (byId !== undefined) return byId;
  const byName = rooms.filter((room) => room.name === trimmed);
  return byName.length === 1 ? byName[0] : undefined;
}

/** Post a visible bubble into a group the bot belongs to. */
export function createMessageRoomTool(deps: MessageRoomToolDeps) {
  return defineTool({
    name: MESSAGE_ROOM_TOOL_NAME,
    label: "发到群聊",
    description:
      "把一条消息发到你所在的群聊，可以附上最多 4 张工作区里的图片。一两句即可；群里其他成员都会被叫醒，要谁接手写 @名字。用于从私聊发言到群里；在群聊的回合里，最终回复直接写在正常回复中，这个工具只在中途要先让群里知道（交接、阶段结果）时用，用了就别在回复里再说一遍。",
    parameters: messageRoomSchema,
    async execute(_toolCallId, params) {
      const text = params.text.trim();
      const images = params.images ?? [];
      if (text === "" && images.length === 0) throw new Error("内容不能为空");
      if (text.length > MESSAGE_ROOM_MAX_CHARS) {
        throw new Error("太长了，请拆成几条分开发。");
      }
      if (images.length > MAX_SENT_IMAGES) {
        throw new Error(`一次最多发 ${String(MAX_SENT_IMAGES)} 张图片`);
      }
      const rooms = deps.listRooms();
      const room = resolveMemberRoom(rooms, params.room);
      if (room === undefined) {
        throw new Error(rooms.length === 0 ? "你还没有加入任何群聊" : "找不到这个群聊");
      }
      let attachments: Attachment[] | undefined;
      if (images.length > 0) {
        if (deps.media === undefined) throw new Error("当前不能发工作区里的图片");
        attachments = await resolveImageAttachments(deps.media, images);
      }
      deps.post(room.id, text, attachments);
      return textToolResult(`已发送到 ${room.name}`);
    },
  });
}
