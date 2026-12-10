/*
 * Offline support for the app shell, and nothing else.
 *
 * Two rules keep this worker out of the way of a running page:
 *  - It only answers requests it can answer *correctly*: navigations, the hashed /assets files
 *    and the handful of shell files precached at install. Every other request (the API, the
 *    socket, media, anything a bot links) is left to the network untouched.
 *  - It never invents a response. When the network is gone and nothing is cached, the request
 *    fails the way the browser expects; a synthetic 503 here used to show up in the owner's
 *    console as "503 (Offline)" for files the page had asked for mid-deploy.
 */

const CACHE_NAME = "pibot-shell-v4";
const DEFAULT_BRAND_NAME = "BadBot";
const DEFAULT_BRAND_ICON = "/icon.svg";

/** The smallest set that lets a cold, offline load paint the app. */
const SHELL_FILES = [
  "/",
  "/index.html",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
  "/manifest.webmanifest",
];

/** A navigation with a warm shell cache waits at most 800ms on a slow mobile network. */
const NAVIGATION_TIMEOUT_MS = 800;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        // One missing file (an older deploy, a proxy hiccup) must not abort the whole install.
        Promise.all(SHELL_FILES.map((path) => cache.add(path).catch(() => undefined))),
      )
      // Take over at once. A phone that never closes the tab would otherwise keep the previous
      // worker (and the index.html it cached) for weeks; the page decides whether to reload.
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

/** Network first with fast fallback to cached shell; cold installs wait for the network. */
async function navigationResponse(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached =
    (await cache.match(request)) || (await cache.match("/index.html")) || (await cache.match("/")) || undefined;
  const network = fetch(request)
    .then((response) => {
      if (response.ok) void cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);

  if (cached === undefined) {
    return await network;
  }

  const timeout = new Promise((resolve) => setTimeout(() => resolve(undefined), NAVIGATION_TIMEOUT_MS));
  const fresh = await Promise.race([network, timeout]);
  if (fresh !== undefined) return fresh;
  // Slow but alive: this request still refreshes the cache in the background without blocking paint.
  void network;
  return cached;
}

/** Hashed by Vite, so a hit is always the right file. */
async function assetResponse(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached !== undefined) return cached;
  const response = await fetch(request);
  if (response.ok) void cache.put(request, response.clone());
  return response;
}

/** Shell files change with a deploy; serve the copy we have and refresh it for the next load. */
async function shellResponse(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const refresh = fetch(request)
    .then((response) => {
      if (response.ok) void cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);
  if (cached !== undefined) return cached;
  const response = await refresh;
  if (response !== undefined) return response;
  return undefined;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Straight through: the API, the socket and media are never cached.
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/ws") || url.pathname.startsWith("/media")) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      navigationResponse(request).then((response) => {
        // Nothing cached and the network is gone: let the browser show its own offline page
        // instead of a fake server error.
        if (response === undefined) throw new Error("offline");
        return response;
      }),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(assetResponse(request));
    return;
  }

  if (SHELL_FILES.includes(url.pathname)) {
    event.respondWith(
      shellResponse(request).then((response) => {
        if (response === undefined) throw new Error("offline");
        return response;
      }),
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = { title: DEFAULT_BRAND_NAME, body: "有新的消息", url: "/" };
  try {
    const parsed = event.data ? event.data.json() : null;
    if (parsed && typeof parsed === "object") payload = { ...payload, ...parsed };
  } catch {
    // Keep the generic notification when a push body is not valid JSON.
  }
  // No page is open (the server pushes only then), so show a dot until the app opens and counts.
  const badge = self.navigator?.setAppBadge ? self.navigator.setAppBadge().catch(() => undefined) : Promise.resolve();
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(payload.title, {
        body: payload.body,
        tag: payload.tag,
        icon: DEFAULT_BRAND_ICON,
        data: { url: payload.url },
      }),
      badge,
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.url || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const existing = clients.find((client) => "focus" in client);
      if (existing) {
        return existing.navigate(target).then(() => existing.focus());
      }
      return self.clients.openWindow(target);
    }),
  );
});
