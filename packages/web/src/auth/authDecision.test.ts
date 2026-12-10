import { describe, expect, it } from "vitest";
import type { AuthState } from "@pibot/protocol";
import { evaluateAuthRouting } from "./authDecision.js";

describe("evaluateAuthRouting", () => {
  it("redirects to /setup with setupForbidden when setup is required but not allowed from this host", () => {
    const state: AuthState = {
      setupRequired: true,
      setupAllowedHere: false,
      signedIn: false,
    };
    const decision = evaluateAuthRouting(state, "/");
    expect(decision.targetRoute).toBe("/setup");
    expect(decision.setupForbidden).toBe(true);
  });

  it("redirects to /setup when setup is required and allowed", () => {
    const state: AuthState = {
      setupRequired: true,
      setupAllowedHere: true,
      signedIn: false,
    };
    const decision = evaluateAuthRouting(state, "/login");
    expect(decision.targetRoute).toBe("/setup");
    expect(decision.setupForbidden).toBeUndefined();

    // If already on /setup, does not trigger a redirect
    const onSetup = evaluateAuthRouting(state, "/setup");
    expect(onSetup.targetRoute).toBeNull();
  });

  it("redirects to /login when not signed in", () => {
    const state: AuthState = {
      setupRequired: false,
      setupAllowedHere: true,
      signedIn: false,
    };
    const decision = evaluateAuthRouting(state, "/chat/bot-1");
    expect(decision.targetRoute).toBe("/login");

    // If already on /login, does not redirect
    const onLogin = evaluateAuthRouting(state, "/login");
    expect(onLogin.targetRoute).toBeNull();
  });

  it("redirects signed-in user away from /login or /setup to /", () => {
    const state: AuthState = {
      setupRequired: false,
      setupAllowedHere: true,
      signedIn: true,
      csrfToken: "csrf-token",
    };
    expect(evaluateAuthRouting(state, "/login").targetRoute).toBe("/");
    expect(evaluateAuthRouting(state, "/setup").targetRoute).toBe("/");
    expect(evaluateAuthRouting(state, "/chat/bot-1").targetRoute).toBeNull();
  });
});
