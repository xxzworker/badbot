import { describe, expect, it } from "vitest";
import { DEFAULT_PREFERENCES, type Preferences } from "@pibot/protocol";
import { shouldNotifyDesktop, shouldNotifyProactive } from "./notifications.js";

function prefs(overrides: Partial<Preferences> = {}): Preferences {
  return { ...DEFAULT_PREFERENCES, ...overrides };
}

const base = { botId: "main", hidden: true, permission: "granted" as const };

describe("shouldNotifyProactive", () => {
  it("notifies for a hidden tab with permission granted", () => {
    expect(shouldNotifyProactive({ ...base, preferences: prefs() })).toBe(true);
  });

  it("skips a muted bot", () => {
    expect(shouldNotifyProactive({ ...base, preferences: prefs({ mutedBots: ["main"] }) })).toBe(false);
    expect(shouldNotifyProactive({ ...base, preferences: prefs({ mutedBots: ["other"] }) })).toBe(true);
  });

  it("skips when the global switch is off or notifications are not allowed", () => {
    expect(shouldNotifyProactive({ ...base, preferences: prefs({ notifyOnProactive: false }) })).toBe(false);
    expect(shouldNotifyProactive({ ...base, preferences: prefs(), permission: "denied" })).toBe(false);
    expect(shouldNotifyProactive({ ...base, preferences: prefs(), permission: "unsupported" })).toBe(false);
  });

  it("skips while the owner is looking at the page or the profile is not loaded", () => {
    expect(shouldNotifyProactive({ ...base, hidden: false, preferences: prefs() })).toBe(false);
    expect(shouldNotifyProactive({ ...base, preferences: null })).toBe(false);
  });
});

describe("shouldNotifyDesktop", () => {
  const message = { id: "m1", botId: "main", role: "assistant" as const, text: "好了", createdAt: 1 };

  it("notifies for a visible reply while the window is hidden", () => {
    expect(shouldNotifyDesktop({ message, preferences: prefs(), hidden: true })).toBe(true);
    expect(shouldNotifyDesktop({ message, preferences: prefs(), hidden: false })).toBe(false);
  });

  it("stays quiet for muted bots, silent replies and the owner's own lines", () => {
    expect(shouldNotifyDesktop({ message, preferences: prefs({ mutedBots: ["main"] }), hidden: true })).toBe(false);
    expect(shouldNotifyDesktop({ message: { ...message, text: "NO_REPLY" }, preferences: prefs(), hidden: true })).toBe(false);
    expect(shouldNotifyDesktop({ message: { ...message, role: "user" }, preferences: prefs(), hidden: true })).toBe(false);
  });
});
