import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createThinkingSummarizer } from "./thinking-status.js";

const model = { id: "m", provider: "p" } as unknown as Model<string>;

function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return { role: "assistant", content: [{ type: "text", text }], stopReason } as unknown as AssistantMessage;
}

describe("thinking summarizer", () => {
  it("asks the bot's model without reasoning or cache writes and reports usage", async () => {
    const completeSimple = vi.fn(async () => reply("正在核对配置"));
    const onUsage = vi.fn();
    const summarize = createThinkingSummarizer({ completeSimple, model: () => model, onUsage });
    const signal = new AbortController().signal;
    await expect(summarize("推理内容", signal)).resolves.toBe("正在核对配置");
    expect(completeSimple).toHaveBeenCalledWith(
      model,
      expect.objectContaining({ messages: [expect.objectContaining({ role: "user", content: "推理内容" })] }),
      { signal, maxTokens: 64, cacheRetention: "none" },
    );
    expect(onUsage).toHaveBeenCalledOnce();
  });

  it("returns nothing on an error reply or without a model", async () => {
    const signal = new AbortController().signal;
    const failing = createThinkingSummarizer({ completeSimple: async () => reply("", "error"), model: () => model });
    await expect(failing("x", signal)).resolves.toBeUndefined();
    const none = createThinkingSummarizer({ completeSimple: async () => reply("正在想"), model: () => undefined });
    await expect(none("x", signal)).resolves.toBeUndefined();
  });
});
