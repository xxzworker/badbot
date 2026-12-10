import { describe, expect, it } from "vitest";
import type { BotView, RoomView } from "@pibot/protocol";
import { prefetchLimit, selectPrefetchKeys } from "./prefetchPolicy.js";

function bot(id: string, lastMessageAt?: number): BotView {
  return { id, name: id, state: "idle", ...(lastMessageAt !== undefined ? { lastMessageAt } : {}) } as BotView;
}

function room(id: string): RoomView {
  return {
    id,
    name: id,
    memberIds: [],
    adminId: "b1",
    speakingBotIds: [],
    queue: [],
    paused: false,
  };
}

describe("prefetchPolicy", () => {
  it("disables background prefetch under Data Saver and caps slow 2G to 2", () => {
    expect(prefetchLimit(false, { saveData: true })).toBe(0);
    expect(prefetchLimit(false, { effectiveType: "2g" })).toBe(2);
    expect(prefetchLimit(true, { effectiveType: "4g" })).toBe(5);
    expect(prefetchLimit(false, { effectiveType: "4g" })).toBe(12);
  });

  it("prioritizes the most recent conversations and skips already-loaded ones", () => {
    const keys = selectPrefetchKeys({
      bots: [bot("old", 100), bot("mid", 500), bot("fresh", 900)],
      rooms: [room("r1"), room("r2")],
      previews: {
        "room:r1": { text: "hi", time: 700 },
        "room:r2": { text: "old", time: 50 },
      },
      loadedKeys: { "bot:fresh": true },
      pageLayout: true,
      network: { effectiveType: "4g" },
    });

    expect(keys).toEqual(["room:r1", "bot:mid", "bot:old", "room:r2"]);
  });
});
