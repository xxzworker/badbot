import type { PushSubscriptionRequest, PushSubscriptionView } from "@pibot/protocol";
import { api } from "./api/index.js";

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

async function registration(): Promise<ServiceWorkerRegistration> {
  if (!pushSupported()) throw new Error("当前浏览器不支持推送");
  return navigator.serviceWorker.ready;
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  const serviceWorker = await registration();
  return serviceWorker.pushManager.getSubscription();
}

function applicationServerKey(publicKey: string): ArrayBuffer {
  const padding = "=".repeat((4 - (publicKey.length % 4)) % 4);
  const normalized = (publicKey + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(normalized);
  return Uint8Array.from(raw, (character) => character.charCodeAt(0)).buffer as ArrayBuffer;
}

function subscriptionRequest(subscription: PushSubscription, label?: string): PushSubscriptionRequest {
  const json = subscription.toJSON();
  const endpoint = json.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") {
    throw new Error("浏览器推送订阅信息不完整");
  }
  return {
    endpoint,
    keys: { p256dh, auth },
    ...(label !== undefined && label.trim() !== "" ? { label: label.trim() } : {}),
  };
}

export async function subscribePush(label?: string): Promise<PushSubscription> {
  const serviceWorker = await registration();
  const config = await api.request<{ publicKey: string }>("/push/config");
  const existing = await serviceWorker.pushManager.getSubscription();
  const subscription =
    existing ??
    (await serviceWorker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKey(config.publicKey),
    }));
  try {
    await api.request<void>("/push/subscriptions", {
      method: "POST",
      body: JSON.stringify(subscriptionRequest(subscription, label)),
    });
  } catch (error) {
    if (existing === null) await subscription.unsubscribe();
    throw error;
  }
  return subscription;
}

export async function unsubscribePush(): Promise<void> {
  const subscription = await currentSubscription();
  if (subscription === null) return;
  await api.request<void>("/push/subscriptions", {
    method: "DELETE",
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  });
  await subscription.unsubscribe();
}

export type PushSubscriptionList = { subscriptions: PushSubscriptionView[] };
