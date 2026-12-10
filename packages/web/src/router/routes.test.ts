import { describe, expect, it } from "vitest";
import { isKnownPath, legacyRedirect, ROUTES } from "./routes.js";

describe("legacyRedirect", () => {
  it("moves /me into the settings center", () => {
    expect(legacyRedirect("/me", "")).toBe(ROUTES.settings.profile);
    expect(legacyRedirect("/me", "#memory")).toBe(ROUTES.settings.memory);
    expect(legacyRedirect("/settings/", "")).toBe(ROUTES.settings.home);
  });
  it("leaves other paths alone", () => {
    expect(legacyRedirect("/settings/models", "")).toBeNull();
    expect(legacyRedirect("/settings", "")).toBeNull();
    expect(legacyRedirect("/chat/main", "")).toBeNull();
  });
});

describe("isKnownPath", () => {
  it("accepts every screen the app renders", () => {
    for (const path of ["/", "/login", "/setup", "/settings", "/settings/models", "/chat/butler", "/rooms/weekend", "/bots/butler", "/bots/butler/library"]) {
      expect(isKnownPath(path)).toBe(true);
    }
  });

  it("rejects anything else instead of falling back to the chat shell", () => {
    for (const path of ["/totally-unknown", "/chat/", "/chatx", "/settingsx", "/setings/models", "/chat/%", "/rooms/%E0%A4", "/bots/%FF"]) {
      expect(isKnownPath(path)).toBe(false);
    }
  });
});
