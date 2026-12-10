import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

/**
 * The service worker answers requests a page makes. What it must never do is invent one: a
 * synthetic error response here reaches the owner's console as a server failure that never
 * happened ("503 Offline"), and a synthetic shell hides a broken deploy.
 *
 * The worker is plain JS outside the TypeScript build, so this runs the file in a small sandbox
 * with a fake Cache Storage and a fake network.
 */

const SOURCE = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://pibot.test";

interface FakeRequest {
  method: string;
  url: string;
  mode: string;
}

interface FakeEvent {
  request?: FakeRequest;
  data?: { json: () => unknown };
  respondWith?: (response: Promise<Response>) => void;
  waitUntil?: (promise: Promise<unknown>) => void;
}

type Network = (path: string) => Promise<Response>;

interface Sandbox {
  /** Runs the install event and waits for the shell cache to be filled. */
  install: () => Promise<void>;
  /** Fires a fetch event; undefined means the worker left the request to the network. */
  fetch: (path: string, mode?: string) => Promise<Response> | undefined;
  /** Fires a push event and waits for waitUntil promises to settle. */
  push: (payload?: unknown) => Promise<void>;
  /** Paths the fake network was asked for. */
  requests: string[];
}

function openSandbox(
  network: Network,
  timer: typeof setTimeout = (() => 0) as unknown as typeof setTimeout,
  navigator?: { setAppBadge?: () => Promise<void> },
): Sandbox {
  const listeners = new Map<string, (event: FakeEvent) => void>();
  const stores = new Map<string, Map<string, Response>>();
  const requests: string[] = [];

  const storeFor = (name: string): Map<string, Response> => {
    const existing = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, existing);
    return existing;
  };
  const keyOf = (target: string | { url: string }): string =>
    new URL(typeof target === "string" ? target : target.url, ORIGIN).pathname;

  const caches = {
    open: async (name: string) => {
      const store = storeFor(name);
      return {
        add: async (path: string) => {
          const response = await network(path);
          if (!response.ok) throw new Error(`precache failed: ${path}`);
          store.set(keyOf(path), response.clone());
        },
        match: async (target: string | { url: string }) => store.get(keyOf(target))?.clone(),
        put: async (target: string | { url: string }, response: Response) => {
          store.set(keyOf(target), response.clone());
        },
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };

  // The worker calls fetch with a Request for navigations and with a path while precaching.
  const trackedNetwork = async (target: string | { url: string }): Promise<Response> => {
    const path = typeof target === "string" ? target : keyOf(target);
    requests.push(path);
    return network(path);
  };

  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: FakeEvent) => void) => {
      listeners.set(type, listener);
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => [],
      openWindow: async () => undefined,
    },
    registration: { showNotification: async () => undefined },
    skipWaiting: async () => undefined,
    ...(navigator !== undefined ? { navigator } : {}),
  };

  // A timeout that never fires: navigations resolve from the fake network in these tests.
  const run = new Function(
    "self",
    "caches",
    "fetch",
    "URL",
    "Response",
    "setTimeout",
    SOURCE,
  ) as (
    self: unknown,
    caches: unknown,
    fetch: unknown,
    url: unknown,
    response: unknown,
    timeout: unknown,
  ) => void;
  run(self, caches, trackedNetwork, URL, Response, timer);

  const listener = (type: string): ((event: FakeEvent) => void) => {
    const found = listeners.get(type);
    if (found === undefined) throw new Error(`no ${type} listener`);
    return found;
  };

  return {
    requests,
    install: async () => {
      const pending: Promise<unknown>[] = [];
      listener("install")({ waitUntil: (promise) => pending.push(promise) });
      await Promise.all(pending);
    },
    fetch: (path, mode = "no-cors") => {
      let answered: Promise<Response> | undefined;
      listener("fetch")({
        request: { method: "GET", url: `${ORIGIN}${path}`, mode },
        respondWith: (response) => {
          answered = response;
        },
      });
      return answered;
    },
    push: async (payload) => {
      const pending: Promise<unknown>[] = [];
      listener("push")({
        ...(payload === undefined ? {} : { data: { json: () => payload } }),
        waitUntil: (promise) => pending.push(promise),
      });
      await Promise.all(pending);
    },
  };
}

const SHELL = ["/", "/index.html", "/icon.svg", "/manifest.webmanifest"];

/** Answers the precache, then behaves however the test wants. */
function networkAfterInstall(after: Network): Network {
  return async (path) => {
    if (SHELL.includes(path)) return new Response(`<html>${path}</html>`, { status: 200 });
    return after(path);
  };
}

const unreachable: Network = async (path) => {
  throw new TypeError(`fetch failed: ${path}`);
};

describe("service worker fetch handling", () => {
  it("leaves requests it has no business answering to the network", async () => {
    const worker = openSandbox(networkAfterInstall(unreachable));
    await worker.install();

    for (const path of ["/api/v1/bots", "/ws", "/media/a.png", "/favicon.ico", "/notes.png"]) {
      expect(worker.fetch(path)).toBeUndefined();
    }
  });

  it("never answers a request with a synthetic server error", async () => {
    const worker = openSandbox(networkAfterInstall(unreachable));
    await worker.install();

    // Uncached hashed asset, network gone: the import fails the way the browser expects.
    await expect(worker.fetch("/assets/gone-123.js")).rejects.toThrow();

    // Navigation with nothing to fall back on would now show the browser's offline page.
    const fresh = openSandbox(unreachable);
    await expect(fresh.fetch("/chat/main", "navigate")).rejects.toThrow();
  });

  it("serves the cached shell for a navigation the network cannot answer", async () => {
    const worker = openSandbox(networkAfterInstall(unreachable));
    await worker.install();

    const answered = worker.fetch("/chat/main", "navigate");
    expect(answered).toBeDefined();
    const response = await answered!;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("/index.html");
  });

  it("serves a hashed asset from the cache without touching the network", async () => {
    const worker = openSandbox(networkAfterInstall(async () => new Response("asset", { status: 200 })));
    await worker.install();
    await worker.fetch("/assets/app-abc.js");
    worker.requests.length = 0;

    const response = await worker.fetch("/assets/app-abc.js")!;
    expect(await response.text()).toBe("asset");
    expect(worker.requests).toEqual([]);
  });

  it("keeps the installed shell when one precache file is missing", async () => {
    const worker = openSandbox(async (path) => {
      if (path === "/icon-192.png") return new Response("gone", { status: 404 });
      if (SHELL.includes(path)) return new Response(`<html>${path}</html>`, { status: 200 });
      throw new TypeError(`fetch failed: ${path}`);
    });
    await worker.install();

    const answered = worker.fetch("/chat/main", "navigate")!;
    expect(await (await answered).text()).toContain("/index.html");
  });

  it("falls back to the cached shell when navigation exceeds the timeout", async () => {
    let installed = false;
    const immediateTimeout = ((fn: () => void) => {
      fn();
      return 0;
    }) as unknown as typeof setTimeout;
    const worker = openSandbox(async (path) => {
      if (!installed) {
        if (SHELL.includes(path)) return new Response(`<html>${path}</html>`, { status: 200 });
        throw new TypeError(`fetch failed: ${path}`);
      }
      return await new Promise<Response>(() => undefined);
    }, immediateTimeout);
    await worker.install();
    installed = true;

    const answered = worker.fetch("/chat/main", "navigate")!;
    const response = await answered;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("/index.html");
  });
});

describe("service worker push badge", () => {
  it("sets a dot badge on push when setAppBadge is available", async () => {
    const setAppBadge = vi.fn(async () => undefined);
    const worker = openSandbox(unreachable, undefined, { setAppBadge });

    await worker.push({ title: "管家", body: "新消息" });

    expect(setAppBadge).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenCalledWith();
  });

  it("ignores missing setAppBadge in the sandbox", async () => {
    const withoutNavigator = openSandbox(unreachable);
    await expect(withoutNavigator.push({ title: "管家" })).resolves.toBeUndefined();

    const withoutMethod = openSandbox(unreachable, undefined, {});
    await expect(withoutMethod.push({ title: "管家" })).resolves.toBeUndefined();
  });
});
