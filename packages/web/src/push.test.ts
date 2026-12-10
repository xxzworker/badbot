// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api/index.js";
import { subscribePush } from "./push.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("subscribePush rollback", () => {
  it.each([true, false])("preserves an existing subscription on API failure (existing: %s)", async (existing) => {
    const failure = new Error("offline");
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const subscription = {
      endpoint: "https://push.example/subscription",
      toJSON: () => ({ endpoint: "https://push.example/subscription", keys: { p256dh: "key", auth: "auth" } }),
      unsubscribe,
    };
    const subscribe = vi.fn().mockResolvedValue(subscription);
    vi.stubGlobal("navigator", {
      serviceWorker: {
        ready: Promise.resolve({
          pushManager: { getSubscription: async () => existing ? subscription : null, subscribe },
        }),
      },
    });
    vi.stubGlobal("PushManager", class {});
    vi.stubGlobal("Notification", class {});
    vi.spyOn(api, "request").mockResolvedValueOnce({ publicKey: "AQID" }).mockRejectedValueOnce(failure);

    await expect(subscribePush()).rejects.toBe(failure);
    expect(subscribe).toHaveBeenCalledTimes(existing ? 0 : 1);
    expect(unsubscribe).toHaveBeenCalledTimes(existing ? 0 : 1);
  });
});
