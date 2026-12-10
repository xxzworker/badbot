import React, { useEffect } from "react";
import { useAuth } from "./AuthContext.js";
import { useNavigate, usePathname } from "../router/index.js";
import { LoginPage } from "../pages/LoginPage.js";
import { Spinner } from "../ui/index.js";
import { settleEarlyClient } from "../connection/earlyClient.js";
import { retryAfterDeploy } from "../utils/chunkReload.js";

// Setup runs once per install; keep it out of the bundle every reload parses.
const SetupPage = React.lazy(
  retryAfterDeploy(() => import("../pages/SetupPage.js").then((mod) => ({ default: mod.SetupPage }))),
);

export const AuthGate: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { status, profile, setupAllowedHere, setupFlowActive } = useAuth();
  const pathname = usePathname();
  const navigate = useNavigate();
  useEffect(() => {
    if (status !== "loading") settleEarlyClient(status === "signed_in");
  }, [status]);
  useEffect(() => {
    if (status === "setup_required" && pathname !== "/setup")
      navigate("/setup", { replace: true });
    else if (status === "signed_out" && pathname !== "/login")
      navigate("/login", { replace: true });
    else if (
      status === "signed_in" &&
      !setupFlowActive &&
      (pathname === "/login" || pathname === "/setup")
    )
      navigate("/", { replace: true });
  }, [status, setupFlowActive, pathname, navigate]);
  if (status === "loading")
    return (
      <main className="auth-page auth-loading">
        <Spinner size={20} />
        <p>正在检查系统状态…</p>
      </main>
    );
  if (status === "setup_required" || setupFlowActive)
    return (
      <React.Suspense
        fallback={
          <main className="auth-page auth-loading">
            <Spinner size={20} />
          </main>
        }
      >
        <SetupPage
          setupAllowedHere={setupAllowedHere}
          skipAccount={profile?.passwordless === true}
        />
      </React.Suspense>
    );
  if (status === "signed_out") return <LoginPage />;
  return <>{children}</>;
};
