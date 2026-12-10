import { describe, expect, it } from "vitest";
import type { SettingsRepoLike } from "../contracts.js";
import { channelRepliesToPhone } from "./enabled.js";

function store(entries: Record<string, unknown>): SettingsRepoLike {
  return {
    get: (key) => entries[key],
    set: (key, value) => {
      entries[key] = value;
    },
  };
}

describe("channelRepliesToPhone", () => {
  it("is false for a bot with no channel", () => {
    expect(channelRepliesToPhone(store({}), "main")).toBe(false);
    expect(channelRepliesToPhone(store({ telegram: { enabled: false, botId: "main" } }), "main")).toBe(false);
    expect(channelRepliesToPhone(store({ telegram: "bad" }), "main")).toBe(false);
  });

  it("is true only for the bot the enabled channel is bound to", () => {
    const settings = store({
      telegram: { enabled: true, botId: "main" },
      feishu: { enabled: false, botId: "work" },
    });
    expect(channelRepliesToPhone(settings, "main")).toBe(true);
    expect(channelRepliesToPhone(settings, "work")).toBe(false);
  });

  it("counts an enabled Feishu channel too", () => {
    expect(channelRepliesToPhone(store({ feishu: { enabled: true, botId: "work" } }), "work")).toBe(true);
  });
});
