import { describe, expect, it } from "vitest";
import type { CreateRoomRequest, RoomConfigView, UpdateRoomRequest } from "@pibot/protocol";
import {
  createCreateRoomTool,
  createUpdateRoomTool,
  type RoomAdminBot,
} from "./room-admin.js";

const bots: RoomAdminBot[] = [
  { id: "alice", name: "Alice" },
  { id: "bob", name: "Bob" },
  { id: "cara", name: "Cara" },
];

function room(overrides: Partial<RoomConfigView> = {}): RoomConfigView {
  return {
    id: "team",
    name: "协作",
    avatar: null,
    memberIds: ["alice", "bob"],
    adminId: "alice",
    topic: "",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function fakeDeps(initialRooms: RoomConfigView[] = [room()]) {
  const created: CreateRoomRequest[] = [];
  const updated: Array<{ id: string; patch: UpdateRoomRequest }> = [];
  let rooms = initialRooms;
  const deps = {
    selfBotId: "alice",
    listRooms: () => rooms,
    listBots: () => bots,
    newRoomId: () => "room-abc12345",
    createRoom: (input: CreateRoomRequest): RoomConfigView => {
      created.push(input);
      const config = room({
        ...input,
        name: input.name.trim(),
        avatar: input.avatar ?? null,
        topic: input.topic ?? "",
        createdAt: 2,
        updatedAt: 2,
      });
      rooms = [...rooms, config];
      return config;
    },
    updateRoom: (id: string, patch: UpdateRoomRequest): RoomConfigView => {
      updated.push({ id, patch });
      const current = rooms.find((item) => item.id === id) ?? room();
      const next = { ...current, ...patch, updatedAt: 3 };
      rooms = rooms.map((item) => (item.id === id ? next : item));
      return next;
    },
  };
  return { deps, created, updated };
}

describe("create_room tool", () => {
  it("adds itself as admin and resolves members by id or name", async () => {
    const { deps, created } = fakeDeps();
    const tool = createCreateRoomTool(deps);
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    const result = await tool.execute(
      "c1",
      { name: " 写周报 ", members: ["bob", "Bob", "cara"], topic: "每周五" },
      undefined,
      undefined,
      context,
    );
    expect(created).toEqual([
      {
        id: "room-abc12345",
        name: " 写周报 ",
        memberIds: ["alice", "bob", "cara"],
        adminId: "alice",
        topic: "每周五",
      },
    ]);
    expect(result.content).toEqual([
      { type: "text", text: "已建群「写周报」（id: room-abc12345），成员：Alice、Bob、Cara。" },
    ]);
  });

  it("rejects an unknown member and a room with no other member", async () => {
    const { deps, created } = fakeDeps();
    const tool = createCreateRoomTool(deps);
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    await expect(
      tool.execute("c1", { name: "临时", members: ["nobody"] }, undefined, undefined, context),
    ).rejects.toThrow("找不到助手「nobody」");
    await expect(
      tool.execute("c1", { name: "临时", members: ["alice"] }, undefined, undefined, context),
    ).rejects.toThrow("群聊至少要有另一个助手");
    expect(created).toEqual([]);
  });
});

describe("update_room tool", () => {
  it("adds and removes members, then renames and retopics", async () => {
    const { deps, updated } = fakeDeps();
    const tool = createUpdateRoomTool(deps);
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    await tool.execute(
      "c1",
      { room: "协作", add: ["cara"], remove: ["bob"], name: "新组", topic: "" },
      undefined,
      undefined,
      context,
    );
    expect(updated).toEqual([
      { id: "team", patch: { memberIds: ["alice", "cara"], name: "新组", topic: "" } },
    ]);
  });

  it("rejects non-admins, removing itself, and empty patches", async () => {
    const { deps } = fakeDeps();
    type ExecuteContext = Parameters<ReturnType<typeof createUpdateRoomTool>["execute"]>[4];
    const context = undefined as unknown as ExecuteContext;
    const bobTool = createUpdateRoomTool({ ...deps, selfBotId: "bob" });
    await expect(
      bobTool.execute("c1", { room: "team", add: ["cara"] }, undefined, undefined, context),
    ).rejects.toThrow("只有群管理员能修改群聊");
    const aliceTool = createUpdateRoomTool(deps);
    await expect(
      aliceTool.execute("c1", { room: "team", remove: ["alice"] }, undefined, undefined, context),
    ).rejects.toThrow("管理员不能把自己移出群聊");
    await expect(
      aliceTool.execute("c1", { room: "team" }, undefined, undefined, context),
    ).rejects.toThrow("没有要修改的内容");
  });

  it("rejects an unknown room and a member that is not in the room", async () => {
    const { deps } = fakeDeps();
    const tool = createUpdateRoomTool(deps);
    type ExecuteContext = Parameters<typeof tool.execute>[4];
    const context = undefined as unknown as ExecuteContext;
    await expect(
      tool.execute("c1", { room: "nope", name: "x" }, undefined, undefined, context),
    ).rejects.toThrow("找不到这个群聊");
    await expect(
      tool.execute("c1", { room: "team", remove: ["cara"] }, undefined, undefined, context),
    ).rejects.toThrow("群聊里没有「cara」");
  });
});
