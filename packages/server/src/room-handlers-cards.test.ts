import { describe, expect, it } from "vitest";
import type { RoomHostLike } from "./contracts.js";
import { createRoomHandlers } from "./room-handlers.js";

describe("room.send and the group's cards", () => {
  it("expires the group's approvals and voids its questions, but keeps its secret cards", async () => {
    const calls: string[] = [];
    const rooms = { post: async () => undefined } as unknown as RoomHostLike;
    const handlers = createRoomHandlers({
      rooms,
      approvalGate: {
        ensure: async () => undefined,
        resolve: () => false,
        recoverAfterRestart: () => 0,
        skipRoom: (roomId) => {
          calls.push(`approval:${roomId}`);
          return 0;
        },
      },
      askUserGate: {
        open: () => undefined,
        resolve: () => false,
        skipRoom: (roomId) => {
          calls.push(`ask:${roomId}`);
          return 0;
        },
      },
      secretGate: {
        open: () => undefined,
        resolve: () => false,
        skipRoom: (roomId) => {
          calls.push(`secret:${roomId}`);
          return 0;
        },
      },
    });
    const result = await handlers.handleRoomSend({ roomId: "team", text: "先做别的" });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["approval:team", "ask:team"]);
  });
});
