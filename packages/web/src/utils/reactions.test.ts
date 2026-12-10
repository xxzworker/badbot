import { describe, expect, it } from "vitest";
import { reactRequest } from "./reactions.js";

describe("reactRequest", () => {
  it("builds a DM request from the bot id", () => {
    expect(reactRequest({ botId: "main" }, "m1", "👍")).toEqual({
      type: "message.react",
      botId: "main",
      messageId: "m1",
      emoji: "👍",
    });
  });

  it("builds a room request from the room id", () => {
    expect(reactRequest({ roomId: "room-1" }, "m1", "❤️")).toEqual({
      type: "message.react",
      roomId: "room-1",
      messageId: "m1",
      emoji: "❤️",
    });
  });

  it("prefers the room when both ids are present", () => {
    const request = reactRequest({ botId: "main", roomId: "room-1" }, "m1", "😂");
    expect(request?.roomId).toBe("room-1");
    expect(request?.botId).toBeUndefined();
  });

  it("returns undefined without a scope", () => {
    expect(reactRequest({}, "m1", "👍")).toBeUndefined();
  });
});
