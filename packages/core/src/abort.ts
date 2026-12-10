export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message));
}

/** Mark a user-initiated cancellation while preserving the tool's useful context. */
export function userAbortError(message = "This operation was aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * Fail at once when the turn was already stopped. pi's AgentSession.abort() waits for every
 * running tool to return, so a tool that opens a long wait on a stopped turn pins the session.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw userAbortError();
}

/**
 * Run `handler` when the turn is stopped, and return a function that detaches it again.
 * Calls `handler` synchronously when `signal` is already aborted, so callers do not need
 * to check for that separately.
 */
export function onAbort(signal: AbortSignal | undefined, handler: () => void): () => void {
  if (signal === undefined) return () => undefined;
  if (signal.aborted) {
    handler();
    return () => undefined;
  }
  signal.addEventListener("abort", handler, { once: true });
  return () => signal.removeEventListener("abort", handler);
}

/**
 * Settle with `promise`, or fail as soon as the turn is stopped. The wait itself keeps
 * running to completion in the background; use it for waits that cannot take a signal
 * (already-sent requests, third-party callbacks) and pass the signal down where possible.
 */
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return await promise;
  if (signal.aborted) throw userAbortError();
  let detach = (): void => undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        detach = onAbort(signal, () => reject(userAbortError()));
      }),
    ]);
  } finally {
    detach();
  }
}
