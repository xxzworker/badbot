import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../types.js";
import { completedReplyAnnouncement, replySnippet } from "./liveAnnouncement.js";

function message(
  id: string,
  role: ChatMessage["role"],
  text: string,
  botId = "bot-guanjia",
): ChatMessage {
  return { id, botId, role, text, createdAt: 0 };
}

const name = (m: ChatMessage): string | null => (m.botId === "bot-guanjia" ? "管家" : null);

describe("replySnippet", () => {
  it("keeps the first sentence and drops the rest", () => {
    expect(replySnippet("查了天气：周日多云。回程建议 4 点前走。")).toBe("查了天气：周日多云。");
  });

  it("collapses whitespace and trims", () => {
    expect(replySnippet("  第一行\n\n  第二行  ")).toBe("第一行 第二行");
  });

  it("cuts a long first sentence at 60 characters", () => {
    const long = "很".repeat(80);
    const snippet = replySnippet(long);
    expect(snippet).toHaveLength(61);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("returns an empty string for an empty reply", () => {
    expect(replySnippet("   \n ")).toBe("");
  });
});

describe("completedReplyAnnouncement", () => {
  const user = message("m1", "user", "帮我看看周末天气");

  it("names the speaker and the first sentence of the finished reply", () => {
    expect(completedReplyAnnouncement([user, message("m2", "assistant", "周日多云。18–24°C。")], null, name)).toBe(
      "管家 回复了：周日多云。",
    );
  });

  it("stays empty while the only reply is still streaming, whatever the deltas say", () => {
    const deltas = ["周", "周日", "周日多云。18–24°C。"];
    const announcements = deltas.map((text) =>
      completedReplyAnnouncement([user, message("m2", "assistant", text)], "m2", name),
    );
    expect(announcements).toEqual(["", "", ""]);
  });

  it("keeps the previous reply while the next one streams, then announces the new one", () => {
    const done = message("m2", "assistant", "第一次回答。");
    const streaming = message("m4", "assistant", "第二次");
    expect(completedReplyAnnouncement([user, done, message("m3", "user", "再问一句"), streaming], "m4", name)).toBe(
      "管家 回复了：第一次回答。",
    );
    expect(completedReplyAnnouncement([user, done, message("m3", "user", "再问一句"), streaming], null, name)).toBe(
      "管家 回复了：第二次",
    );
  });

  it("skips replies with no text and falls back to the bare snippet without a name", () => {
    expect(completedReplyAnnouncement([user, message("m2", "assistant", "  ")], null, name)).toBe("");
    expect(completedReplyAnnouncement([user, message("m2", "assistant", "好的。", "bot-other")], null, name)).toBe(
      "好的。",
    );
  });

  it("has nothing to say before the first reply", () => {
    expect(completedReplyAnnouncement([], null, name)).toBe("");
    expect(completedReplyAnnouncement([user], null, name)).toBe("");
  });
});
