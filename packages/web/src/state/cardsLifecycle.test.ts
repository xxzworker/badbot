import { describe, expect, it } from "vitest";
import type { OpenCardRequest, ToolCallView } from "@pibot/protocol";
import { chatReducer, initialChatState } from "./chatReducer.js";
import type { ChatState } from "../types.js";

function cardTool(id: string, name: "ask_user" | "request_secret", roomId?: string): ToolCallView {
  return {
    id,
    botId: "main",
    messageId: "m1",
    name,
    class: "card",
    summary: name === "ask_user" ? "问你：选哪个" : "请求密钥：K",
    status: "running",
    startedAt: 1,
    ...(roomId !== undefined ? { roomId } : {}),
  };
}

const ask: OpenCardRequest = { type: "ask.request", askId: "a1", botId: "main", question: "选哪个", options: ["甲", "乙"] };
const secret: OpenCardRequest = { type: "secret.request", secretId: "s1", botId: "main", keyName: "K" };

function withHistory(state: ChatState, cards: OpenCardRequest[] | undefined, tools: ToolCallView[] = []): ChatState {
  return chatReducer(state, {
    type: "local.setHistory",
    botId: "main",
    messages: [],
    tools,
    hasMore: false,
    ...(cards !== undefined ? { cards } : {}),
  });
}

describe("cards that end the turn", () => {
  it("keeps a bot's room cards when only its private chat is reset", () => {
    let state = withHistory(initialChatState, [ask, secret]);
    state = chatReducer(state, { ...ask, askId: "room-ask", roomId: "team" });
    state = chatReducer(state, { ...secret, secretId: "room-secret", roomId: "team" });
    state = chatReducer(state, { type: "chat.reset", botId: "main" });
    expect(Object.keys(state.asks)).toEqual(["room-ask"]);
    expect(Object.keys(state.secretRequests)).toEqual(["room-secret"]);
  });

  it("routes browser handover requests and resolutions through the public reducer", () => {
    const requested = chatReducer(initialChatState, {
      type: "browser.handover",
      handoverId: "browser-1",
      botId: "main",
      instruction: "请在浏览器中登录",
    });
    expect(requested.handovers["browser-1"]).toEqual({
      handoverId: "browser-1",
      botId: "main",
      instruction: "请在浏览器中登录",
    });
    expect(chatReducer(requested, {
      type: "browser.handover.resolved",
      handoverId: "browser-1",
      decision: "returned",
    }).handovers).toEqual({});
  });

  it("a reopened page gets its open cards back from history", () => {
    const state = withHistory(initialChatState, [ask, secret], [cardTool("a1", "ask_user"), cardTool("s1", "request_secret")]);
    expect(Object.keys(state.asks)).toEqual(["a1"]);
    expect(Object.keys(state.secretRequests)).toEqual(["s1"]);
  });

  it("history drops a card settled elsewhere, keeps a group's, and an older server changes nothing", () => {
    let state = withHistory(initialChatState, [ask, secret]);
    state = chatReducer(state, { type: "ask.request", askId: "g1", botId: "main", question: "q", options: ["x", "y"], roomId: "team" });
    expect(withHistory(state, undefined).asks).toEqual(state.asks);
    const after = withHistory(state, [secret]);
    expect(Object.keys(after.asks)).toEqual(["g1"]);
    expect(Object.keys(after.secretRequests)).toEqual(["s1"]);
  });

  it("an answer closes the card and fills its row in place", () => {
    let state = withHistory(initialChatState, [ask], [cardTool("a1", "ask_user")]);
    state = chatReducer(state, { type: "ask.resolved", askId: "a1", decision: "answered", answer: "乙" });
    expect(state.asks).toEqual({});
    expect(state.conversations["bot:main"]?.tools["a1"]).toMatchObject({ status: "ok", output: "乙" });
  });

  it("a voided question and a saved key say so on their rows", () => {
    let state = withHistory(initialChatState, [ask, secret], [cardTool("a1", "ask_user"), cardTool("s1", "request_secret")]);
    state = chatReducer(state, { type: "ask.resolved", askId: "a1", decision: "skipped" });
    state = chatReducer(state, { type: "secret.resolved", secretId: "s1", decision: "provided" });
    const tools = state.conversations["bot:main"]?.tools;
    expect(tools?.["a1"]?.status).toBe("cancelled");
    expect(tools?.["s1"]).toMatchObject({ status: "ok", output: "已提供" });
    expect(state.secretRequests).toEqual({});
  });
});
