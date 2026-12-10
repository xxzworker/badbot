import { describe, expect, it } from "vitest";
import { promisesLaterStep } from "./later-promise.js";

describe("promisesLaterStep", () => {
  it.each([
    // The reply that ended the 2026-11-12 run with nothing armed.
    "已给 claude 发了 /compact，正在压缩它的上下文。等它压完，我就把审查全项目的要求发过去。",
    "等 codex 跑完测试再合并。",
    "构建跑完之后我再看日志。",
    "稍后我再确认一下部署结果。",
    "我会盯着这个任务，有问题告诉你。",
    "有结果了我就告诉你。",
    // The 2026-11-26 reply that watched nothing.
    "我只在旁边看进度。",
    "我在一旁盯着，有问题再叫你。",
    "我先盯着进度，有变化告诉你。",
    "后面我看着进展就行。",
    "Once it finishes compacting, I'll send the review request.",
    "I'll check back in a few minutes.",
  ])("finds a later step in %s", (text) => {
    expect(promisesLaterStep(text)).toBe(true);
  });

  it.each([
    "测试全部通过，已经推到 main。",
    "等你确认后我再动手改。",
    "你看完之后我再调整。",
    "压缩已完成，审查要求也发过去了。",
    "看着像是网络问题，我换了个源，已经装好了。",
    "截图里在旁边看到了设置按钮。",
    "我看着进度条停在 50%，所以先停掉了。",
    "跑这个命令：\n```\nwait_until_done && echo 等它跑完我就退出\n```",
    "Done: all tests pass.",
  ])("leaves %s alone", (text) => {
    expect(promisesLaterStep(text)).toBe(false);
  });
});
