// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES, type AuthState, type Profile } from "@pibot/protocol";
import { api } from "../api/index.js";
import { AuthProvider, useAuth } from "./AuthContext.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let latest: ReturnType<typeof useAuth>;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

function Harness(): null {
  latest = useAuth();
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("auth state races", () => {
  it("does not restore signed-in state after logout when an older auth check completes", async () => {
    let finishCheck!: (state: AuthState) => void;
    const profile: Profile = { displayName: "管理员", avatar: null, createdAt: 1, preferences: { ...DEFAULT_PREFERENCES, theme: "light" } };
    const signedIn: AuthState = { setupRequired: false, setupAllowedHere: true, signedIn: true, profile, csrfToken: "old-token" };
    vi.spyOn(api, "getAuthState").mockResolvedValueOnce(signedIn)
      .mockImplementationOnce(() => new Promise((resolve) => { finishCheck = resolve; }));
    vi.spyOn(api, "logout").mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<AuthProvider><Harness /></AuthProvider>));
    expect(latest.status).toBe("signed_in");
    let reloading!: Promise<void>;
    act(() => { reloading = latest.reloadAuth(); });
    await act(async () => latest.logout());
    expect(latest.status).toBe("signed_out");
    await act(async () => { finishCheck(signedIn); await reloading; });
    expect(latest.status).toBe("signed_out");
    expect(latest.profile).toBeNull();
  });
});
