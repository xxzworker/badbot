import { describe, expect, it } from "vitest";
import { chatReducer, initialChatState } from "./chatReducer.js";

const bot = { id: "new", name: "New", state: "idle" as const, activeJobs: 0 };

describe("created bot state", () => {
  it("inserts without a broadcast, survives an older list, and accepts later updates", () => {
    let state = chatReducer(initialChatState, { type: "local.addCreatedBot", bot });
    state = chatReducer(state, { type: "local.setBots", bots: [], preserveIds: [bot.id] });
    expect(state.bots).toEqual([bot]);
    state = chatReducer(state, { type: "bot.update", bot: { ...bot, state: "running" } });
    expect(state.bots[0]?.state).toBe("running");
    state = chatReducer(state, { type: "local.addCreatedBot", bot });
    expect(state.bots).toHaveLength(1);
    expect(state.bots[0]?.state).toBe("running");
    state = chatReducer(state, { type: "local.setBots", bots: [] });
    expect(state.bots).toEqual([]);
  });
});
