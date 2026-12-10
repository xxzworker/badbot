import { describe, expect, it } from "vitest";
import type { ServerEvent, SubagentActivityView } from "@pibot/protocol";
import { chatReducer, initialChatState } from "./chatReducer.js";
import { activeSubagents } from "../hooks/useSubagentActivity.js";
import type { ChatState } from "../types.js";

const event = (fields: Partial<SubagentActivityView>): ServerEvent => ({
  type: "subagent.activity",
  id: "r1",
  botId: "main",
  role: "browser",
  state: "step",
  at: 1,
  ...fields,
});
const run = (state: ChatState, ...events: ServerEvent[]): ChatState => events.reduce(chatReducer, state);

describe("subagent.activity", () => {
  it("keeps a run while it goes, counts its steps, and drops it when it finishes", () => {
    const going = run(initialChatState, event({ state: "started" }), event({ step: "打开 a.com" }), event({ step: "读页面", notice: "登录页" }));
    expect(going.subagents["r1"]).toMatchObject({ role: "browser", state: "step", step: "读页面", notice: "登录页", steps: 2 });
    expect(run(going, event({ state: "finished" })).subagents).toEqual({});
  });

  it("takes a new frame without counting a step, also for a run first seen through it", () => {
    const screen = { id: "host:a", name: "办公室 Mac" };
    const going = run(initialChatState, event({ step: "点「保存」" }), event({ state: "screen", step: "点「保存」", screen: { ...screen, frame: 7 } }));
    expect(going.subagents["r1"]).toMatchObject({ step: "点「保存」", steps: 1, screen: { frame: 7 } });
    // A page opened mid-run catches up on the next frame.
    expect(run(initialChatState, event({ state: "screen", screen: { ...screen, frame: 8 } })).subagents["r1"]).toMatchObject({ steps: 0, screen: { frame: 8 } });
  });

  it("ignores a state it does not know and a finish for a run it never saw", () => {
    const going = run(initialChatState, event({ state: "started" }));
    const unknown = { ...event({}), state: "paused" } as unknown as ServerEvent;
    expect(chatReducer(going, unknown)).toBe(going);
    expect(chatReducer(going, event({ id: "r9", state: "finished" }))).toBe(going);
  });

  it("keeps a role it does not know, which no consumer of a known role picks up", () => {
    const state = run(
      initialChatState,
      event({ id: "r1", role: "browser", at: 2 }),
      event({ id: "r2", role: "future-role", at: 1 }),
      event({ id: "r3", botId: "other", role: "browser", at: 3 }),
    );
    expect(activeSubagents(state.subagents, "main").map((item) => item.id)).toEqual(["r2", "r1"]);
    expect(activeSubagents(state.subagents, "main", "browser").map((item) => item.id)).toEqual(["r1"]);
    expect(activeSubagents(state.subagents, "main", "desktop")).toEqual([]);
  });

  it("starts the runs over on a reconnect, since a finish sent while down never arrives", () => {
    const connected = chatReducer(initialChatState, { type: "local.setConnectionStatus", status: "connected" });
    const going = run(connected, event({ state: "started" }));
    const down = chatReducer(going, { type: "local.setConnectionStatus", status: "reconnecting" });
    expect(down.subagents["r1"]).toBeDefined();
    expect(chatReducer(down, { type: "local.setConnectionStatus", status: "connected" }).subagents).toEqual({});
    // Staying connected keeps them.
    expect(chatReducer(going, { type: "local.setConnectionStatus", status: "connected" }).subagents["r1"]).toBeDefined();
  });
});
