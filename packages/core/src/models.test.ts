import { describe, expect, it } from "vitest";
import { createModelRuntime } from "./models.js";

describe("createModelRuntime", () => {
  it("registers a custom endpoint and applies runtime keys for custom and built-in providers", async () => {
    const runtime = await createModelRuntime({
      custom: { baseUrl: "http://127.0.0.1:11434/v1/", modelId: "llama3" },
      getApiKey: (providerId) => {
        if (providerId === "custom") return "custom-key";
        if (providerId === "deepseek") return "deepseek-key";
        return undefined;
      },
    });

    expect(runtime.getModel("custom", "llama3")).toMatchObject({
      id: "llama3",
      provider: "custom",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    expect(await runtime.getAuth("custom", { env: {} })).toMatchObject({ auth: { apiKey: "custom-key" } });
    expect(await runtime.getAuth("deepseek", { env: {} })).toMatchObject({ auth: { apiKey: "deepseek-key" } });
    expect(await runtime.getAuth("openai", { env: {} })).toBeUndefined();
  });
});
