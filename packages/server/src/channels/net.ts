/** Shared request plumbing for the IM channel adapters. */

/** Codes meaning the TCP connection was never made, so the request never reached the API. */
const PRE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted === true) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * True when fetch failed before connecting. Only then is a resend safe: an error after the
 * connection was made (reset, timeout) may follow a message the server already delivered.
 * Idea from openclaw extensions/telegram/src/network-errors.ts (isSafeToRetrySendError).
 */
export function isPreConnectError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const item = queue.shift();
    if (typeof item !== "object" || item === null || seen.has(item)) continue;
    seen.add(item);
    const code: unknown = Reflect.get(item, "code");
    if (typeof code === "string" && PRE_CONNECT_CODES.has(code)) return true;
    queue.push(Reflect.get(item, "cause"));
    const errors: unknown = Reflect.get(item, "errors");
    if (Array.isArray(errors)) queue.push(...errors);
  }
  return false;
}

/** The caller's signal plus a deadline, so a half-open connection cannot hang a request. */
export function timeoutSignal(ms: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}
