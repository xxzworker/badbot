import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readNullableString, readString } from "./rows.js";

export type Verdict =
  | { kind: "new" }
  | { kind: "replay"; receipt: unknown }
  | { kind: "conflict" }
  | { kind: "uncertain" };

type RequestState = "pending" | "done";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    const entries: unknown[] = value;
    return entries.map((entry) => canonicalize(entry));
  }
  if (value !== null && typeof value === "object") {
    const source: Record<string, unknown> = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalize(source[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  const json = JSON.stringify(canonicalize(value));
  if (json === undefined) {
    throw new TypeError("request payload is not JSON-serializable");
  }
  return json;
}

/** sha256 hex of the payload's canonical JSON (object keys sorted). */
export function requestFingerprint(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

function serializeReceipt(receipt: unknown): string {
  const json = JSON.stringify(receipt);
  return json === undefined ? "null" : json;
}

function parseState(value: string): RequestState {
  switch (value) {
    case "pending":
    case "done":
      return value;
    default:
      throw new Error(`unknown request state in database: ${value}`);
  }
}

function parseReceipt(raw: string | null): unknown {
  if (raw === null) {
    return null;
  }
  const receipt: unknown = JSON.parse(raw);
  return receipt;
}

/**
 * Interface-level idempotency keyed by (user, bot, request_id). The verdict
 * distinguishes "never seen" from "already done" (safe to replay), "different
 * payload" (conflict) and "pending from this or a previous process" (the
 * previous attempt may still be in flight, so the caller must not resend).
 *
 * Re-implemented from the request_id idea in DS-Bot `src/host/requests.js` (Apache-2.0).
 *
 * `runId` should be a random string generated once per process start.
 */
export class RequestsRepo {
  private readonly db: DatabaseSync;
  private readonly userId: string;
  private readonly runId: string;

  constructor(db: DatabaseSync, userId: string, runId: string) {
    this.db = db;
    this.userId = userId;
    this.runId = runId;
  }

  admit(botId: string, requestId: string, payload: unknown): Verdict {
    const payloadFingerprint = requestFingerprint(payload);
    const row = this.db
      .prepare(
        `SELECT fingerprint, state, receipt_json, run_id FROM requests
         WHERE user_id = ? AND bot_id = ? AND request_id = ?`,
      )
      .get(this.userId, botId, requestId);

    if (row === undefined) {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO requests
             (user_id, bot_id, request_id, fingerprint, state, receipt_json, run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(this.userId, botId, requestId, payloadFingerprint, "pending", this.runId, now, now);
      return { kind: "new" };
    }

    if (readString(row, "fingerprint") !== payloadFingerprint) {
      return { kind: "conflict" };
    }

    const state = parseState(readString(row, "state"));
    if (state === "done") {
      return { kind: "replay", receipt: parseReceipt(readNullableString(row, "receipt_json")) };
    }

    // Same payload and still pending: either this process already accepted it
    // (duplicate submit while running) or a previous process crashed between
    // writing pending and sending. In both cases we cannot prove it was not
    // sent, so the caller must treat it as uncertain.
    return { kind: "uncertain" };
  }

  /** Marks the pending request as done. Returns false if it was not pending. */
  complete(botId: string, requestId: string, receipt: unknown): boolean {
    const result = this.db
      .prepare(
        `UPDATE requests SET state = ?, receipt_json = ?, updated_at = ?
         WHERE user_id = ? AND bot_id = ? AND request_id = ? AND state = ?`,
      )
      .run(
        "done",
        serializeReceipt(receipt),
        Date.now(),
        this.userId,
        botId,
        requestId,
        "pending",
      );
    return Number(result.changes) > 0;
  }

  /** Removes a pending request that was never sent. Returns false if not pending. */
  abandon(botId: string, requestId: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM requests
         WHERE user_id = ? AND bot_id = ? AND request_id = ? AND state = ?`,
      )
      .run(this.userId, botId, requestId, "pending");
    return Number(result.changes) > 0;
  }
}
