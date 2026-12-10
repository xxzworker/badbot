import { describe, expect, it } from "vitest";
import { recorderErrorMessage, recorderMimeType } from "./useRecorder.js";

describe("recorderMimeType", () => {
  it("prefers Opus WebM and falls back to Safari MP4", () => {
    expect(recorderMimeType({ isTypeSupported: (type) => type === "audio/webm;codecs=opus" })).toBe("audio/webm;codecs=opus");
    expect(recorderMimeType({ isTypeSupported: (type) => type === "audio/mp4" })).toBe("audio/mp4");
  });
});

describe("recorderErrorMessage", () => {
  const named = (name: string, message: string): Error => Object.assign(new Error(message), { name });

  it("turns getUserMedia failures into Chinese", () => {
    expect(recorderErrorMessage(named("NotAllowedError", "Permission denied"))).toContain("麦克风权限");
    expect(recorderErrorMessage(named("NotFoundError", "Requested device not found"))).toBe("没有找到麦克风");
    expect(recorderErrorMessage(named("NotReadableError", "Could not start audio source"))).toContain("占用");
  });

  it("keeps Chinese messages and hides other English ones", () => {
    expect(recorderErrorMessage(new Error("浏览器不支持录音"))).toBe("浏览器不支持录音");
    expect(recorderErrorMessage(new Error("boom"))).toBe("语音输入失败，请稍后重试");
    expect(recorderErrorMessage("x")).toBe("语音输入失败，请稍后重试");
  });
});
