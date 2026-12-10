import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  AuthState,
  Profile,
  UpdateProfileRequest,
} from "@pibot/protocol";
import { api, ApiRequestError } from "../api/index.js";
import { applyTheme } from "../utils/theme.js";
import { clearBootstrapSnapshot } from "../state/bootstrapCache.js";

export type AuthGateStatus = "loading" | "setup_required" | "signed_out" | "signed_in";

const AUTH_ACTIVE_KEY = "pibot.authActive";
const LOCAL_ONBOARDING_DONE_KEY = "pibot.localOnboardingDone";

function localOnboardingDone(): boolean {
  try {
    return localStorage.getItem(LOCAL_ONBOARDING_DONE_KEY) === "1";
  } catch {
    return false;
  }
}

function readInitialAuthStatus(): AuthGateStatus {
  try {
    if (typeof window !== "undefined" && localStorage.getItem(AUTH_ACTIVE_KEY) === "1") {
      return "signed_in";
    }
  } catch {}
  return "loading";
}

interface AuthContextValue {
  status: AuthGateStatus;
  profile: Profile | null;
  setupAllowedHere: boolean;
  /** No password yet (local one-time link): the login page explains how to get back in. */
  passwordless: boolean;
  /** The speech-to-text provider can take browser recordings: the composer shows the mic. */
  dictation: boolean;
  setupFlowActive: boolean;
  csrfToken: string | null;
  login: (password: string, code?: string) => Promise<void>;
  setup: (password: string, displayName?: string) => Promise<void>;
  finishSetupFlow: () => void;
  logout: () => Promise<void>;
  updateProfile: (data: UpdateProfileRequest) => Promise<Profile>;
  reloadAuth: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}

export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [status, setStatus] = useState<AuthGateStatus>(readInitialAuthStatus);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [setupAllowedHere, setSetupAllowedHere] = useState(true);
  const [passwordless, setPasswordless] = useState(false);
  const [dictation, setDictation] = useState(false);
  const [setupFlowActive, setSetupFlowActive] = useState(false);
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const authRevision = useRef(0);

  const syncState = useCallback((state: AuthState) => {
    setSetupAllowedHere(state.setupAllowedHere);
    setPasswordless(state.passwordless === true);
    setDictation(state.dictation === true);
    if (state.setupRequired) {
      try {
        localStorage.removeItem(AUTH_ACTIVE_KEY);
      } catch {}
      clearBootstrapSnapshot();
      setStatus("setup_required");
      setProfile(null);
      setCsrfToken(null);
      setSetupFlowActive(false);
    } else if (state.signedIn && state.profile) {
      try {
        localStorage.setItem(AUTH_ACTIVE_KEY, "1");
      } catch {}
      setStatus("signed_in");
      setProfile(state.profile);
      setCsrfToken(state.csrfToken ?? null);
      setSetupFlowActive(state.profile.passwordless === true && !localOnboardingDone());
      if (state.profile.preferences?.theme) {
        applyTheme(state.profile.preferences.theme);
      }
    } else {
      try {
        localStorage.removeItem(AUTH_ACTIVE_KEY);
      } catch {}
      clearBootstrapSnapshot();
      setStatus("signed_out");
      setProfile(null);
      setCsrfToken(null);
      setSetupFlowActive(false);
    }
  }, []);

  const reloadAuth = useCallback(async (isCancelled: () => boolean = () => false) => {
    const revision = ++authRevision.current;
    const cancelled = (): boolean => isCancelled() || revision !== authRevision.current;
    // A failed check is not a signed-out answer: the server may be restarting (dev watch, deploy)
    // while the page reloads. Keep the current status and ask again; only a 4xx means "no".
    for (let attempt = 0; !cancelled(); attempt++) {
      try {
        const state = await api.getAuthState();
        if (!cancelled()) syncState(state);
        return;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
          console.error("Failed to load auth state:", err);
          if (!cancelled()) setStatus("signed_out");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 3000)));
      }
    }
  }, [syncState]);

  useEffect(() => {
    let cancelled = false;
    void reloadAuth(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [reloadAuth]);

  // Dynamic system theme listener if current preference is "system"
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");

    const handleChange = () => {
      if (profile?.preferences?.theme === "system") {
        applyTheme("system");
      }
    };

    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [profile?.preferences?.theme]);

  const login = useCallback(
    async (password: string, code?: string) => {
      authRevision.current += 1;
      const result = await api.login(code === undefined ? { password } : { password, code });
      try {
        localStorage.setItem(AUTH_ACTIVE_KEY, "1");
      } catch {}
      setStatus("signed_in");
      setProfile(result.profile);
      setCsrfToken(result.csrfToken);
      setSetupFlowActive(false);
      if (result.profile.preferences?.theme) {
        applyTheme(result.profile.preferences.theme);
      }
    },
    []
  );

  const setup = useCallback(
    async (password: string, displayName?: string) => {
      authRevision.current += 1;
      const result = await api.setup(displayName ? { password, displayName } : { password });
      try {
        localStorage.setItem(AUTH_ACTIVE_KEY, "1");
      } catch {}
      setStatus("signed_in");
      setProfile(result.profile);
      setCsrfToken(result.csrfToken);
      setSetupFlowActive(true);
      if (result.profile.preferences?.theme) {
        applyTheme(result.profile.preferences.theme);
      }
    },
    []
  );

  const logout = useCallback(async () => {
    authRevision.current += 1;
    try {
      localStorage.removeItem(AUTH_ACTIVE_KEY);
    } catch {}
    clearBootstrapSnapshot();
    try {
      await api.logout();
    } catch {
      // Ignore
    }
    api.setCsrfToken(null);
    setStatus("signed_out");
    setProfile(null);
    setCsrfToken(null);
    setSetupFlowActive(false);
  }, []);

  const finishSetupFlow = useCallback(() => {
    if (profile?.passwordless === true) {
      try {
        localStorage.setItem(LOCAL_ONBOARDING_DONE_KEY, "1");
      } catch {}
    }
    setSetupFlowActive(false);
  }, [profile?.passwordless]);

  const updateProfile = useCallback(
    async (data: UpdateProfileRequest): Promise<Profile> => {
      const updated = await api.updateProfile(data);
      setProfile(updated);
      if (updated.preferences?.theme) {
        applyTheme(updated.preferences.theme);
      }
      return updated;
    },
    []
  );

  return (
    <AuthContext.Provider
      value={{
        status,
        profile,
        setupAllowedHere,
        passwordless,
        dictation,
        setupFlowActive,
        csrfToken,
        login,
        setup,
        finishSetupFlow,
        logout,
        updateProfile,
        reloadAuth,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};
