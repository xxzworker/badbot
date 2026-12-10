import { describe, expect, it, vi } from "vitest";
import { readAndroidNavigatePath, sendAndroidNotification } from "./androidBridge.js";

describe("Android bridge", () => {
  it("accepts only absolute navigation paths", () => {
    expect(readAndroidNavigatePath(new CustomEvent("navigate", { detail: "/chat/bot" }))).toBe("/chat/bot");
    expect(readAndroidNavigatePath(new CustomEvent("navigate", { detail: "https://outside" }))).toBeNull();
    expect(readAndroidNavigatePath(new CustomEvent("navigate", { detail: "//outside" }))).toBeNull();
  });

  it("serializes native notification payloads", () => {
    const notify = vi.fn();
    sendAndroidNotification({ notify }, { title: "助手", body: "你好", conversationPath: "/chat/a", tag: "bot:a" });
    expect(notify).toHaveBeenCalledWith(JSON.stringify({ title: "助手", body: "你好", conversationPath: "/chat/a", tag: "bot:a" }));
  });
});
