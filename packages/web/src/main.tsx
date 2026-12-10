import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { openEarlyClient } from "./connection/earlyClient.js";
import { applyAccent, readAccent } from "./utils/accent.js";
import { readAppHeightPx } from "./utils/appHeight.js";
import { preloadMarkdown } from "./utils/markdown.js";
import { applyInitialUiStyle } from "./utils/uiStyle.js";
import "./index.css";

// Apply persisted theme accent and UI style before first paint.
applyAccent(readAccent());
applyInitialUiStyle();
// The desktop shell reports its OS ("darwin" lays out the traffic lights); a plain browser has none.
document.documentElement.dataset.platform = window.pibotDesktop?.platform ?? "web";

// Seeded dev scenarios never open a socket. Builds without the fixtures ignore ?scenario= (App.tsx).
if (!((import.meta.env.DEV || __PIBOT_DEV_SCENARIOS__) && new URLSearchParams(window.location.search).has("scenario"))) {
  openEarlyClient();
}
// Off the first screen's bundle, but fetched now, alongside the socket and the history it renders.
preloadMarkdown();

// iOS Safari does not shrink the layout (or dvh) for the on-screen keyboard; it pans the page instead,
// and on the first focus that pan lands before the keyboard finishes opening, leaving the composer under it.
// Size the app to the visual viewport and keep the document unpanned so the composer always sits above it.
function syncAppHeight(): void {
  const vv = window.visualViewport;
  const height = readAppHeightPx(vv?.height, window.innerHeight);
  if (height === null) return;
  document.documentElement.style.setProperty("--app-height", `${String(height)}px`);
  if (window.scrollY !== 0 || (vv != null && vv.offsetTop !== 0)) window.scrollTo(0, 0);
}

const vv = window.visualViewport;
if (vv) {
  vv.addEventListener("resize", syncAppHeight);
  vv.addEventListener("scroll", syncAppHeight);
}
window.addEventListener("resize", syncAppHeight);
window.addEventListener("pageshow", syncAppHeight);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") syncAppHeight();
});
window.addEventListener("focusin", () => {
  syncAppHeight();
  // The keyboard animates in over ~300ms; resize may fire late or only once.
  setTimeout(syncAppHeight, 100);
  setTimeout(syncAppHeight, 350);
});
window.addEventListener("focusout", () => setTimeout(syncAppHeight, 100));
syncAppHeight();

// A deploy replaces every hashed chunk, so a page that is still running — or a Service Worker
// handing back an older index.html on a slow phone network — asks for files that no longer exist
// and paints nothing. Clear the shell cache and reload once; the second load gets the current
// index. The marker stops a broken deploy from looping the tab.
const STALE_SHELL_KEY = "pibot:stale-shell-reload";

function recoverFromStaleShell(): void {
  if (sessionStorage.getItem(STALE_SHELL_KEY) === "1") return;
  sessionStorage.setItem(STALE_SHELL_KEY, "1");
  const reload = () => window.location.reload();
  if (!("caches" in window)) {
    reload();
    return;
  }
  void caches
    .keys()
    .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
    .catch(() => undefined)
    .then(reload);
}

window.addEventListener("vite:preloadError", recoverFromStaleShell);
window.addEventListener("error", (event) => {
  const message = String(event.message ?? "");
  if (/dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(message)) {
    recoverFromStaleShell();
  }
});

const rootElement = document.getElementById("root");
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}

// The shell loaded, so the marker can go: a later deploy may recover again.
window.setTimeout(() => sessionStorage.removeItem(STALE_SHELL_KEY), 10000);

// Register minimal PWA service worker if supported
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Ignore registration errors
    });
  });
}
