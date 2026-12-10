import { describe, expect, it } from "vitest";
import { askBotArgsFrom, askOutBubbleId, isAskOutBubbleId } from "./display.js";

describe("askBotArgsFrom", () => {
  it("reads bot and message", () => {
    expect(askBotArgsFrom({ bot: "bob", message: "在吗", priority: true })).toEqual({
      bot: "bob",
      message: "在吗",
    });
  });

  it("rejects missing or blank fields", () => {
    expect(askBotArgsFrom({ bot: "bob" })).toBeUndefined();
    expect(askBotArgsFrom({ message: "在吗" })).toBeUndefined();
    expect(askBotArgsFrom({ bot: "  ", message: "在吗" })).toBeUndefined();
    expect(askBotArgsFrom("nope")).toBeUndefined();
  });
});

describe("askOutBubbleId", () => {
  it("prefixes the tool call id", () => {
    expect(askOutBubbleId("a1")).toBe("ask-out:a1");
    expect(isAskOutBubbleId("ask-out:a1")).toBe(true);
    expect(isAskOutBubbleId("say:a1")).toBe(false);
  });
});
