import type { ServerEvent } from "@pibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { createModelFallback } from "./model-fallback.js";

describe("createModelFallback", () => {
  it("retries transient failure once, switches to fallback, emits model.fallback, and activates cooldown", async () => {
    const emitted: ServerEvent[] = [];
    const switched: string[] = [];
    let activeModel = "primary";
    let clock = 1000;

    const prompt = vi.fn(async () => {
      if (activeModel === "primary") {
        throw new Error("502 Bad Gateway");
      }
    });

    const fallback = createModelFallback({
      botId: "b1",
      initialModel: "primary",
      fallbackModel: "backup",
      session: { prompt },
      setModel: async (modelId) => {
        activeModel = modelId;
        switched.push(modelId);
      },
      now: () => clock,
      emit: (events) => emitted.push(...events),
      abortRequested: () => false,
      disposed: () => false,
      retryDelayMs: 0,
    });

    await fallback.promptWithFallback("hello");
    // 2 primary attempts (initial + transient retry) + 1 fallback attempt
    expect(prompt).toHaveBeenCalledTimes(3);
    expect(switched).toEqual(["backup", "primary"]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: "model.fallback", from: "primary", to: "backup" });

    // Next turn within cooldown skips primary and stays quiet.
    clock += 1000;
    await fallback.promptWithFallback("next");
    expect(prompt).toHaveBeenCalledTimes(4);
    expect(switched).toEqual(["backup", "primary", "backup", "primary"]);
    expect(emitted).toHaveLength(1);

    // resetCooldown forces primary attempt again.
    fallback.resetCooldown();
    await fallback.promptWithFallback("after key");
    expect(prompt).toHaveBeenCalledTimes(7);
  });
});
