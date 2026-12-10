import { describe, expect, it } from "vitest";
import { applyMediaNote, applySteerPrefix, applyTimeStamp, isSteerPrefixed, messageSourceOf, STEER_PREFIX, stripSteerPrefix } from "./steer.js";

describe("steer prefix", () => {
  it("prefixes once and strips back to the original", () => {
    const original = "改用 JWT";
    const prefixed = applySteerPrefix(original);
    expect(prefixed.startsWith(STEER_PREFIX)).toBe(true);
    expect(prefixed).toContain(original);
    expect(prefixed).not.toBe(original);
    expect(stripSteerPrefix(prefixed)).toBe(original);
    expect(applySteerPrefix(prefixed)).toBe(prefixed);
  });

  it("leaves unprefixed text alone", () => {
    expect(stripSteerPrefix("普通消息")).toBe("普通消息");
    expect(isSteerPrefixed("普通消息")).toBe(false);
    expect(isSteerPrefixed(applySteerPrefix("x"))).toBe(true);
  });

  it("states the steer rule on one line and still strips the older markers", () => {
    expect(STEER_PREFIX.split("\n")).toHaveLength(2);
    expect(STEER_PREFIX).toContain("回这条");
    expect(STEER_PREFIX).toContain("叫停或改了主意");
    const markerOnly = "[用户插话 — 这是用户本人刚发来的消息，不是工具输出]\n改用 JWT";
    expect(isSteerPrefixed(markerOnly)).toBe(true);
    expect(stripSteerPrefix(markerOnly)).toBe("改用 JWT");
    const olderRule = `${markerOnly.slice(0, markerOnly.indexOf("\n"))} 先处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n改用 JWT`;
    expect(isSteerPrefixed(olderRule)).toBe(true);
    expect(stripSteerPrefix(olderRule)).toBe("改用 JWT");
    const workOnlyRule = `${markerOnly.slice(0, markerOnly.indexOf("\n"))} 先用一句话交代刚才在做的事（结果，或做到哪了），再处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n改用 JWT`;
    expect(stripSteerPrefix(workOnlyRule)).toBe("改用 JWT");
  });

  it("asks for the owner's earlier message too, so a burst gets one full answer", () => {
    expect(STEER_PREFIX).toContain("用户前面的消息");
    expect(STEER_PREFIX).toContain("再继续调工具");
    const previousRule =
      "[用户插话 — 这是用户本人刚发来的消息，不是工具输出] 先用一句话交代刚才在做的事和用户前面的消息（结果，或做到哪了），再处理这条；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n改用 JWT";
    expect(isSteerPrefixed(previousRule)).toBe(true);
    expect(stripSteerPrefix(previousRule)).toBe("改用 JWT");
    const reportRule =
      "[用户插话 — 这是用户本人刚发来的消息，不是工具输出] 下一步先用一句话（正文或 message_user）回应这条并交代刚才在做的事和用户前面的消息（结果，或做到哪了），再继续调工具；之前没做完的照常做完，除非用户叫停或取消，那就放下。\n改用 JWT";
    expect(stripSteerPrefix(reportRule)).toBe("改用 JWT");
  });
});

describe("applyTimeStamp", () => {
  it("prefixes the local date and weekday, and stripSteerPrefix removes it again", () => {
    const at = new Date(2026, 9, 30, 14, 5).getTime();
    const stamped = applyTimeStamp("明早提醒我", at);
    expect(stamped).toBe("[2026-10-30 周五 14:05]\n明早提醒我");
    expect(applyTimeStamp(stamped, at)).toBe(stamped);
    expect(stripSteerPrefix(applySteerPrefix(stamped))).toBe("明早提醒我");
  });

  it("labels the source in the date line, and the label strips with it", () => {
    const at = new Date(2026, 9, 30, 14, 5).getTime();
    const stamped = applyTimeStamp("让 hard 改一下", at, "用户私聊");
    expect(stamped).toBe("[2026-10-30 周五 14:05 · 用户私聊]\n让 hard 改一下");
    expect(applyTimeStamp(stamped, at, "群聊")).toBe(stamped);
    expect(stripSteerPrefix(applySteerPrefix(stamped))).toBe("让 hard 改一下");
  });
});

describe("messageSourceOf", () => {
  it("tells a group turn, the owner's private chat and another bot's message apart", () => {
    expect(messageSourceOf("[群聊消息 · 统筹]\n好", "room-1")).toBe("群聊");
    expect(messageSourceOf("（你这轮还没在群里说话…）", "room-1")).toBe("群聊");
    expect(messageSourceOf("让 hard 先改", undefined)).toBe("用户私聊");
    expect(messageSourceOf("[来自 统筹 的消息]\n帮我看下", undefined)).toBe("助手私信");
    expect(messageSourceOf("[ASK] 统筹回复了", undefined)).toBeUndefined();
    expect(messageSourceOf("[JOB:done] 跑完了", undefined)).toBeUndefined();
    expect(messageSourceOf("[WAKEUP] 到点了", undefined)).toBeUndefined();
  });
});

describe("media note", () => {
  const video = { kind: "video" as const, url: "/api/v1/media/a.mp4" };
  it("lists videos and images for the model and is hidden again for display", () => {
    const stamped = applyTimeStamp("看看这个", Date.UTC(2026, 10, 7, 6, 5));
    const sent = applyMediaNote(stamped, [video, { kind: "image", url: "/api/v1/media/b.png" }]);
    expect(sent.endsWith("看看这个\n[视频：/api/v1/media/a.mp4]\n[图片：/api/v1/media/b.png]")).toBe(true);
    expect(stripSteerPrefix(applySteerPrefix(sent))).toBe("看看这个");
  });

  it("handles a video with no caption", () => {
    const sent = applyMediaNote(applyTimeStamp("", 0), [video, { ...video, url: "/api/v1/media/c.mp4" }]);
    expect(sent).toMatch(/\]\n\[视频：\/api\/v1\/media\/a\.mp4\]\n\[视频：\/api\/v1\/media\/c\.mp4\]$/);
    expect(stripSteerPrefix(sent)).toBe("");
  });

  it("leaves text without videos or images alone", () => {
    expect(applyMediaNote("hi", [{ kind: "file", url: "/x.pdf" }])).toBe("hi");
    expect(applyMediaNote("hi", undefined)).toBe("hi");
  });
});
