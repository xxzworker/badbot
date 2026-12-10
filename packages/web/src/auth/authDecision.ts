import type { AuthState } from "@pibot/protocol";

export interface AuthDecision {
  targetRoute: string | null;
  setupForbidden?: boolean;
}

export function evaluateAuthRouting(
  state: AuthState,
  currentPath: string
): AuthDecision {
  if (state.setupRequired) {
    if (!state.setupAllowedHere) {
      return {
        targetRoute: "/setup",
        setupForbidden: true,
      };
    }
    return {
      targetRoute: currentPath === "/setup" ? null : "/setup",
    };
  }

  if (!state.signedIn) {
    return {
      targetRoute: currentPath === "/login" ? null : "/login",
    };
  }

  // User is signed in
  if (currentPath === "/login" || currentPath === "/setup") {
    return {
      targetRoute: "/",
    };
  }

  return {
    targetRoute: null,
  };
}
