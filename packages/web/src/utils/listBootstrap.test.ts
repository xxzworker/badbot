import { describe, expect, it } from "vitest";
import { botViewsFromHttp, roomViewsFromHttp } from "./listBootstrap.js";

describe("listBootstrap", () => {
  it("turns HTTP bots into idle sidebar rows", () => {
    expect(
      botViewsFromHttp([
        { id: "main", name: "管家", avatar: "🤖" },
        { id: "work", name: "工作" },
      ]),
    ).toEqual([
      { id: "main", name: "管家", avatar: "🤖", state: "idle", activeJobs: 0 },
      { id: "work", name: "工作", state: "idle", activeJobs: 0 },
    ]);
  });

  it("turns HTTP rooms into quiet sidebar rows", () => {
    expect(
      roomViewsFromHttp([
        {
          id: "home",
          name: "家庭",
          avatar: "🏠",
          memberIds: ["main", "work"],
          adminId: "main",
        },
      ]),
    ).toEqual([
      {
        id: "home",
        name: "家庭",
        avatar: "🏠",
        memberIds: ["main", "work"],
        adminId: "main",
        speakingBotIds: [],
        queue: [],
        paused: false,
      },
    ]);
  });
});
