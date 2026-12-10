import { describe, expect, it } from "vitest";
import type { ServerEvent } from "@pibot/protocol";
import {
  ASK_USER_ANSWER_MAX,
  ASK_USER_OPEN_RESULT,
  ASK_USER_TOOL_NAME,
  askAnswerText,
  createAskUserGate,
  createAskUserTool,
  normalizeAskAnswer,
  normalizeAskOptions,
} from "./ask-user.js";
import { CARD_ANSWER_PREFIX, isCardAnswerText, isOpenCardResult, type CardTarget } from "./owner-card.js";
import { enterRoomTurn } from "../rooms/turn-context.js";
import { memoryCardsRepo } from "../store/test-helpers.js";
import { CardsRepo } from "../store/cards-repo.js";

type ExecuteContext = Parameters<ReturnType<typeof createAskUserTool>["execute"]>[4];
const context = undefined as unknown as ExecuteContext;

function setup(repo: CardsRepo = memoryCardsRepo()) {
  const events: ServerEvent[] = [];
  const wakes: Array<{ target: CardTarget; text: string }> = [];
  const gate = createAskUserGate({
    repo,
    onEvent: (event) => events.push(event),
    wake: (target, text) => wakes.push({ target, text }),
  });
  return { repo, events, wakes, gate };
}

describe("normalizeAskOptions", () => {
  it("trims, requires 2–4 unique non-empty options", () => {
    expect(normalizeAskOptions([" 甲 ", "乙"])).toEqual(["甲", "乙"]);
    expect(normalizeAskOptions(["甲"])).toBeUndefined();
    expect(normalizeAskOptions(["甲", "甲"])).toBeUndefined();
    expect(normalizeAskOptions(["甲", "乙", "丙", "丁", "戊"])).toBeUndefined();
    expect(normalizeAskOptions(["甲", ""])).toBeUndefined();
  });
});

describe("normalizeAskAnswer", () => {
  it("trims and rejects empty or overlong text", () => {
    expect(normalizeAskAnswer("  甲  ")).toBe("甲");
    expect(normalizeAskAnswer("")).toBeUndefined();
    expect(normalizeAskAnswer("   ")).toBeUndefined();
    expect(normalizeAskAnswer("x".repeat(ASK_USER_ANSWER_MAX))).toHaveLength(ASK_USER_ANSWER_MAX);
    expect(normalizeAskAnswer("x".repeat(ASK_USER_ANSWER_MAX + 1))).toBeUndefined();
  });
});

describe("AskUserGate", () => {
  it("opens without waiting, answers once and wakes the bot with the answer", () => {
    const { events, wakes, gate } = setup();
    gate.open({ botId: "main", askId: "a1", question: "选哪个？", options: ["甲", "乙"] });
    expect(events).toEqual([{ type: "ask.request", askId: "a1", botId: "main", question: "选哪个？", options: ["甲", "乙"] }]);
    expect(gate.openRequests().map((request) => request.askId)).toEqual(["a1"]);

    expect(gate.resolve("a1", " 乙 ")).toBe(true);
    expect(gate.resolve("a1", "甲")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "ask.resolved", askId: "a1", answer: "乙", decision: "answered" });
    expect(wakes).toEqual([{ target: { botId: "main" }, text: askAnswerText("选哪个？", "乙") }]);
    expect(wakes[0]?.text.startsWith(CARD_ANSWER_PREFIX)).toBe(true);
    expect(isCardAnswerText(wakes[0]?.text ?? "")).toBe(true);
    expect(gate.openRequests()).toEqual([]);
    expect(gate.card("a1")).toMatchObject({ status: "answered", answer: "乙" });
  });

  it("accepts a custom answer and rejects an empty or overlong one without settling", () => {
    const { gate } = setup();
    gate.open({ botId: "main", askId: "a2", question: "去哪？", options: ["北京", "上海"] });
    expect(gate.resolve("a2", "   ")).toBe(false);
    expect(gate.resolve("a2", "x".repeat(ASK_USER_ANSWER_MAX + 1))).toBe(false);
    expect(gate.resolve("a2", "杭州")).toBe(true);
    expect(gate.card("a2")?.answer).toBe("杭州");
  });

  it("a new message voids the card: no wake, and a late answer is refused", () => {
    const { events, wakes, gate } = setup();
    gate.open({ botId: "main", askId: "a3", question: "q", options: ["a", "b"] });
    gate.open({ botId: "other", askId: "a4", question: "q", options: ["a", "b"] });
    expect(gate.skipPending("main", "private")).toBe(1);
    expect(events.at(-1)).toEqual({ type: "ask.resolved", askId: "a3", decision: "skipped" });
    expect(gate.resolve("a3", "a")).toBe(false);
    expect(wakes).toEqual([]);
    expect(gate.openRequests().map((request) => request.askId)).toEqual(["a4"]);
  });

  it("survives a restart: a new gate on the same store still answers the card", () => {
    const first = setup();
    first.gate.open({ botId: "main", askId: "a5", question: "q", options: ["a", "b"] });
    const second = setup(first.repo);
    expect(second.gate.openRequests().map((request) => request.askId)).toEqual(["a5"]);
    expect(second.gate.resolve("a5", "b")).toBe(true);
    expect(second.wakes).toHaveLength(1);
  });
});

describe("ask_user tool", () => {
  it("opens the card and ends the turn at once", async () => {
    const { events, gate } = setup();
    const tool = createAskUserTool({ botId: "main", gate });
    expect(tool.name).toBe(ASK_USER_TOOL_NAME);
    const result = await tool.execute("call-1", { question: " 选哪个 ", options: ["甲", "乙"] }, undefined, undefined, context);
    expect(result.terminate).toBe(true);
    expect(isOpenCardResult(result)).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: ASK_USER_OPEN_RESULT }]);
    expect(events[0]).toMatchObject({ type: "ask.request", askId: "call-1", question: "选哪个" });
  });

  it("rejects a short option list without opening a card", async () => {
    const { events, gate } = setup();
    const tool = createAskUserTool({ botId: "main", gate });
    await expect(tool.execute("c", { question: "q", options: ["only"] }, undefined, undefined, context)).rejects.toThrow("选项");
    expect(events).toEqual([]);
  });

  it("does not open a card when the turn is already stopped", async () => {
    const { events, gate } = setup();
    const tool = createAskUserTool({ botId: "main", gate });
    const stopped = new AbortController();
    stopped.abort();
    await expect(tool.execute("c", { question: "q", options: ["a", "b"] }, stopped.signal, undefined, context)).rejects.toThrow(/abort/i);
    expect(events).toEqual([]);
  });
});

describe("AskUserGate: a card raised inside a group turn", () => {
  it("carries the room, outlives a private message, is voided by the group and answers there", () => {
    const { events, wakes, gate } = setup();
    const leave = enterRoomTurn("main", "team");
    gate.open({ botId: "main", askId: "g1", question: "q", options: ["a", "b"] });
    gate.open({ botId: "main", askId: "g2", question: "q", options: ["a", "b"] });
    leave();
    expect(events[0]).toMatchObject({ type: "ask.request", roomId: "team" });
    expect(gate.skipPending("main", "private")).toBe(0);
    expect(gate.resolve("g1", "a")).toBe(true);
    expect(wakes[0]?.target).toEqual({ botId: "main", roomId: "team" });
    expect(gate.skipRoom("team")).toBe(1);
    expect(gate.openRequests()).toEqual([]);
  });
});
