import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PushService, type PushSender } from "./push.js";
import { FileSecretsStore } from "./secrets.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "pibot-push-race-"));
  dirs.push(dir);
  const settings = new Map<string, unknown>();
  let finish: (() => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const sender: PushSender = () => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  const service = new PushService({
    settings: { get: (key) => settings.get(key), set: (key, value) => { settings.set(key, value); } },
    secrets: new FileSecretsStore(join(dir, "secrets.json"), {}), sender, now: () => 100,
  });
  const subscription = { endpoint: "https://push.example/one", keys: { p256dh: "key", auth: "auth" }, label: "旧设备" };
  service.upsert(subscription, 1);
  return { service, subscription, settings, finish: () => finish?.(), fail: () => fail?.(Object.assign(new Error("gone"), { statusCode: 410 })) };
}

describe("push subscription changes during delivery", () => {
  it("preserves new subscriptions and edits made while a send is pending", async () => {
    const h = harness();
    const sending = h.service.sendTest();
    h.service.upsert({ ...h.subscription, label: "新名称" }, 2);
    h.service.upsert({ ...h.subscription, endpoint: "https://push.example/two", label: "第二台" }, 3);
    h.finish();
    await sending;
    expect(h.service.list()).toEqual([
      expect.objectContaining({ label: "第二台", lastSuccessAt: null }),
      expect.objectContaining({ label: "新名称", lastSuccessAt: 100 }),
    ]);
  });

  it("does not resurrect a subscription removed during a send", async () => {
    const h = harness();
    const sending = h.service.sendTest();
    h.service.remove(h.subscription.endpoint);
    h.finish();
    await sending;
    expect(h.service.list()).toEqual([]);
  });

  it("does not remove refreshed keys when an older subscription returns 410", async () => {
    const h = harness();
    const sending = h.service.sendTest();
    h.service.upsert({ ...h.subscription, keys: { p256dh: "new-key", auth: "new-auth" } }, 2);
    h.fail();
    await sending;
    expect(h.service.list()).toHaveLength(1);
    expect(h.settings.get("push_subscriptions")).toMatchObject([{ keys: { p256dh: "new-key", auth: "new-auth" } }]);
  });
});
