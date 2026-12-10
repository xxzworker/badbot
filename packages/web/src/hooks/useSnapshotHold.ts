import { useEffect, useState } from "react";

/** Longest a conversation opened from the saved snapshot waits for the server's copy. */
export const SNAPSHOT_HOLD_MS = 1000;

/**
 * Whether the open conversation should still wait for the server before it is laid out.
 * Rows from this browser's snapshot are yesterday's tail: shown at once, the list landed on them
 * and then jumped a screen when the server's page replaced them with the new messages. The list
 * keeps its skeleton until that page lands, and falls back to the snapshot only if the server is
 * slower than SNAPSHOT_HOLD_MS (or unreachable).
 */
export function useSnapshotHold(key: string | null, cached: boolean): boolean {
  const [expired, setExpired] = useState<string | null>(null);
  const waiting = key !== null && cached && expired !== key;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setExpired(key), SNAPSHOT_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, key]);
  return waiting;
}
