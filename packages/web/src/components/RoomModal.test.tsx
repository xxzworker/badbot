import { describe, expect, it } from "vitest";
import type { BotView } from "@pibot/protocol";
import { defaultRoomName } from "./RoomModal.js";

const bot = (name: string): BotView => ({ id: `bot-${name}`, name, state: "idle", activeJobs: 0 });

describe("defaultRoomName", () => {
  it("joins up to three member names and marks the rest with 等", () => {
    expect(defaultRoomName([bot("管家"), bot("码农")])).toBe("管家、码农");
    expect(defaultRoomName([bot("管家"), bot("码农"), bot("书童"), bot("早报")])).toBe("管家、码农、书童等");
  });
});
