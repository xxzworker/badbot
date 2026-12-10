import { describe, expect, it } from "vitest";
import { parseRoomWakeupId, roomWakeupId } from "./wakeup-id.js";

describe("room wakeup owner ids", () => {
  it("round-trips a room and a member", () => {
    const id = roomWakeupId("team", "alice");
    expect(id).toBe("room:team:alice");
    expect(parseRoomWakeupId(id)).toEqual({ roomId: "team", botId: "alice" });
  });

  it("keeps bot ids that are not room owned untouched", () => {
    expect(parseRoomWakeupId("alice")).toBeUndefined();
    expect(parseRoomWakeupId("main")).toBeUndefined();
  });

  it("rejects synthetic ids without both parts", () => {
    expect(parseRoomWakeupId("room:")).toBeUndefined();
    expect(parseRoomWakeupId("room::alice")).toBeUndefined();
    expect(parseRoomWakeupId("room:team:")).toBeUndefined();
  });
});
