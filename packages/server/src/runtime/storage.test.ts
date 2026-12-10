import { describe, expect, it } from "vitest";
import * as core from "@pibot/core";
import { builtInDefaultModel } from "./storage.js";

describe("builtInDefaultModel", () => {
  it("keeps pibot's default while its provider has a key, or when nothing has one", () => {
    expect(builtInDefaultModel(core, (id) => id === "opencode-go" || id === "deepseek")).toBe(core.DEFAULT_BOT_MODEL);
    expect(builtInDefaultModel(core, () => false)).toBe(core.DEFAULT_BOT_MODEL);
  });

  it("uses the keyed provider's first model when only that one has a key", () => {
    expect(builtInDefaultModel(core, (id) => id === "deepseek")).toBe(core.listChatModels({ readyProviders: ["deepseek"] })[0]?.id);
    expect(builtInDefaultModel(core, (id) => id === "deepseek")).toMatch(/^deepseek\//);
  });
});
