import { createHash } from "node:crypto";
import {
  DEFAULT_BRAND_NAME,
  type PushPayload,
  type PushSubscriptionRequest,
  type PushSubscriptionView,
} from "@pibot/protocol";
import webpush, { type PushSubscription as WebPushSubscription } from "web-push";
import type { SettingsRepoLike } from "./contracts.js";
import { FileSecretsStore } from "./secrets.js";

const SETTINGS_KEY = "push_subscriptions";

interface StoredPushSubscription extends PushSubscriptionRequest {
  id: string;
  label: string;
  createdAt: number;
  lastSuccessAt: number | null;
}

export type PushSender = (subscription: WebPushSubscription, payload: string) => Promise<void>;

export interface PushServiceLike {
  config(): { publicKey: string };
  list(): PushSubscriptionView[];
  upsert(input: PushSubscriptionRequest, now: number): void;
  remove(endpoint: string): boolean;
  removeById(id: string): boolean;
  sendTest(): Promise<void>;
  notifyProactive(payload: PushPayload): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function subscriptionId(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
}

function parseStored(value: unknown): StoredPushSubscription[] {
  if (!Array.isArray(value)) return [];
  const rows: StoredPushSubscription[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const endpoint = item["endpoint"];
    const keys = item["keys"];
    const label = item["label"];
    const createdAt = item["createdAt"];
    const lastSuccessAt = item["lastSuccessAt"];
    if (
      typeof endpoint !== "string" ||
      !isRecord(keys) ||
      typeof keys["p256dh"] !== "string" ||
      typeof keys["auth"] !== "string" ||
      typeof createdAt !== "number"
    ) {
      continue;
    }
    rows.push({
      id: subscriptionId(endpoint),
      endpoint,
      keys: { p256dh: keys["p256dh"], auth: keys["auth"] },
      label: typeof label === "string" && label.trim() !== "" ? label : "浏览器",
      createdAt,
      lastSuccessAt: typeof lastSuccessAt === "number" ? lastSuccessAt : null,
    });
  }
  return rows;
}

function statusCodeOf(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const statusCode = error["statusCode"];
  return typeof statusCode === "number" ? statusCode : undefined;
}

export interface PushServiceOptions {
  settings: SettingsRepoLike;
  secrets: FileSecretsStore;
  now?: () => number;
  sender?: PushSender;
  subject?: string;
  brandName?: string;
}

/** Settings-backed Web Push subscriptions and the VAPID sender. */
export class PushService implements PushServiceLike {
  private readonly settings: SettingsRepoLike;
  private readonly secrets: FileSecretsStore;
  private readonly now: () => number;
  private readonly sender: PushSender;
  private readonly brandName: string;

  constructor(options: PushServiceOptions) {
    this.settings = options.settings;
    this.secrets = options.secrets;
    this.now = options.now ?? Date.now;
    this.brandName = options.brandName ?? DEFAULT_BRAND_NAME;
    const subject = options.subject ?? "mailto:pibot@localhost";
    this.secrets.ensureVapid();
    this.sender =
      options.sender ??
      (async (subscription, payload) => {
        const vapid = this.secrets.ensureVapid();
        await webpush.sendNotification(subscription, payload, {
          vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
          contentEncoding: "aes128gcm",
        });
      });
  }

  private rows(): StoredPushSubscription[] {
    return parseStored(this.settings.get(SETTINGS_KEY));
  }

  private save(rows: StoredPushSubscription[]): void {
    this.settings.set(SETTINGS_KEY, rows);
  }

  config(): { publicKey: string } {
    return { publicKey: this.secrets.ensureVapid().publicKey };
  }

  list(): PushSubscriptionView[] {
    return this.rows()
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ id, label, createdAt, lastSuccessAt }) => ({ id, label, createdAt, lastSuccessAt }));
  }

  upsert(input: PushSubscriptionRequest, now: number): void {
    const rows = this.rows();
    const id = subscriptionId(input.endpoint);
    const index = rows.findIndex((row) => row.id === id || row.endpoint === input.endpoint);
    const previous = index >= 0 ? rows[index] : undefined;
    const next: StoredPushSubscription = {
      id,
      endpoint: input.endpoint,
      keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
      label: input.label?.trim() || previous?.label || "浏览器",
      createdAt: previous?.createdAt ?? now,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
    };
    if (index >= 0) rows[index] = next;
    else rows.push(next);
    this.save(rows);
  }

  remove(endpoint: string): boolean {
    const rows = this.rows();
    const next = rows.filter((row) => row.endpoint !== endpoint);
    if (next.length === rows.length) return false;
    this.save(next);
    return true;
  }

  removeById(id: string): boolean {
    const rows = this.rows();
    const next = rows.filter((row) => row.id !== id);
    if (next.length === rows.length) return false;
    this.save(next);
    return true;
  }

  private async sendAll(payload: PushPayload): Promise<void> {
    const rows = this.rows();
    const serialized = JSON.stringify(payload);
    for (const row of rows) {
      let expired = false;
      try {
        await this.sender({ endpoint: row.endpoint, keys: row.keys }, serialized);
      } catch (error) {
        const status = statusCodeOf(error);
        if (status !== 404 && status !== 410) continue;
        expired = true;
      }
      // A settings request may have edited or removed subscriptions while the send awaited.
      // Apply only this result to the current row, and leave replacement keys alone.
      const current = this.rows();
      const index = current.findIndex((entry) => entry.endpoint === row.endpoint && entry.createdAt === row.createdAt &&
        entry.keys.p256dh === row.keys.p256dh && entry.keys.auth === row.keys.auth);
      const latest = current[index];
      if (latest === undefined) continue;
      if (expired) current.splice(index, 1);
      else current[index] = { ...latest, lastSuccessAt: this.now() };
      this.save(current);
    }
  }

  async sendTest(): Promise<void> {
    await this.sendAll({ title: this.brandName, body: "推送测试成功", url: "/", tag: "pibot-test" });
  }

  async notifyProactive(payload: PushPayload): Promise<void> {
    await this.sendAll(payload);
  }
}

export function pushSubscriptionId(endpoint: string): string {
  return subscriptionId(endpoint);
}
